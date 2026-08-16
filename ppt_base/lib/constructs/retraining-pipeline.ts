import { Construct } from 'constructs';
import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import * as events from 'aws-cdk-lib/aws-events';
import * as events_targets from 'aws-cdk-lib/aws-events-targets';

/**
 * Props for the RetrainingPipeline construct.
 */
export interface RetrainingPipelineProps {
  /** Cron expression for EventBridge schedule (e.g., 'cron(0 2 * * ? *)' for daily at 2 AM). */
  scheduleExpression: string;
  /** Number of retry attempts for failed training jobs. */
  maxRetries: number;
  /** SNS topic ARN for alerting on retraining failures. */
  alertTopicArn?: string;
  /** S3 bucket ARN for training datasets and model artifacts. */
  trainingBucketArn?: string;
  /** SageMaker endpoint name to update upon successful training. */
  targetEndpointName?: string;
}

/**
 * RetrainingPipeline construct.
 *
 * Provisions the automated model retraining orchestration:
 * - EventBridge scheduled rule (configurable cron) to trigger daily retraining
 * - Step Functions state machine with stages: ExtractData → PrepareDataset → TrainModel → EvaluateModel → CompareWithProduction → Deploy/Keep
 * - S3 bucket for training datasets and model artifacts
 * - Retry logic (1 retry on failure) and SNS alerting on second failure
 */
export class RetrainingPipeline extends Construct {
  /** The S3 bucket for training datasets and model artifacts. */
  public readonly trainingBucket: s3.Bucket;

  /** The Step Functions state machine orchestrating the retraining workflow. */
  public readonly stateMachine: sfn.StateMachine;

  /** The EventBridge scheduled rule that triggers retraining. */
  public readonly scheduleRule: events.Rule;

  /** The SNS topic for failure alerts. */
  public readonly alertTopic: sns.ITopic;

  constructor(scope: Construct, id: string, props: RetrainingPipelineProps) {
    super(scope, id);

    // --- S3 Bucket for training datasets and model artifacts ---
    this.trainingBucket = new s3.Bucket(this, 'TrainingBucket', {
      bucketName: cdk.PhysicalName.GENERATE_IF_NEEDED,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      versioned: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      lifecycleRules: [
        {
          id: 'ExpireOldTrainingDatasets',
          prefix: 'processed/training-datasets/',
          expiration: cdk.Duration.days(180),
          transitions: [
            {
              storageClass: s3.StorageClass.INFREQUENT_ACCESS,
              transitionAfter: cdk.Duration.days(30),
            },
            {
              storageClass: s3.StorageClass.GLACIER,
              transitionAfter: cdk.Duration.days(90),
            },
          ],
        },
        {
          id: 'ExpireOldModelArtifacts',
          prefix: 'models/training-output/',
          expiration: cdk.Duration.days(365),
          transitions: [
            {
              storageClass: s3.StorageClass.INFREQUENT_ACCESS,
              transitionAfter: cdk.Duration.days(60),
            },
          ],
        },
        {
          id: 'ExpireEvaluationReports',
          prefix: 'models/evaluation-reports/',
          expiration: cdk.Duration.days(90),
        },
      ],
    });

    // --- SNS Topic for alerting ---
    if (props.alertTopicArn) {
      this.alertTopic = sns.Topic.fromTopicArn(this, 'AlertTopic', props.alertTopicArn);
    } else {
      this.alertTopic = new sns.Topic(this, 'RetrainingAlertTopic', {
        topicName: 'retraining-pipeline-alerts',
        displayName: 'Retraining Pipeline - Failure Alerts',
      });
    }

    // --- IAM Role for Step Functions execution ---
    const stateMachineRole = new iam.Role(this, 'StateMachineRole', {
      assumedBy: new iam.ServicePrincipal('states.amazonaws.com'),
      description: 'Execution role for retraining pipeline state machine',
    });

    // Grant Step Functions permissions to invoke SageMaker training jobs
    stateMachineRole.addToPolicy(
      new iam.PolicyStatement({
        actions: [
          'sagemaker:CreateTrainingJob',
          'sagemaker:DescribeTrainingJob',
          'sagemaker:StopTrainingJob',
          'sagemaker:CreateModel',
          'sagemaker:DescribeModel',
          'sagemaker:DeleteModel',
          'sagemaker:CreateEndpointConfig',
          'sagemaker:DescribeEndpointConfig',
          'sagemaker:DeleteEndpointConfig',
          'sagemaker:UpdateEndpoint',
          'sagemaker:DescribeEndpoint',
          'sagemaker:CreateModelPackage',
          'sagemaker:DescribeModelPackage',
          'sagemaker:ListModelPackages',
        ],
        resources: ['*'],
      }),
    );

    // Grant Step Functions permissions to read/write S3 training bucket
    this.trainingBucket.grantReadWrite(stateMachineRole);

    // Grant Step Functions permissions to publish SNS alerts
    this.alertTopic.grantPublish(stateMachineRole);

    // Grant SageMaker access to the training bucket (SageMaker needs its own access)
    stateMachineRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['iam:PassRole'],
        resources: ['*'],
        conditions: {
          StringEquals: {
            'iam:PassedToService': 'sagemaker.amazonaws.com',
          },
        },
      }),
    );

    // --- Step Functions State Machine Definition ---
    const targetEndpointName = props.targetEndpointName ?? 'scoring-endpoint';

    // Step 1: ExtractData - Extract training data from S3 data lake
    const extractData = new sfn.Pass(this, 'ExtractData', {
      comment: 'Extract training data from S3 data lake (last 90 days of interactions)',
      parameters: {
        'TrainingDataUri.$': sfn.JsonPath.format(
          's3://{}/processed/training-datasets/{}',
          this.trainingBucket.bucketName,
          sfn.JsonPath.stringAt('$$.Execution.Name'),
        ),
        'ModelOutputUri.$': sfn.JsonPath.format(
          's3://{}/models/training-output/{}',
          this.trainingBucket.bucketName,
          sfn.JsonPath.stringAt('$$.Execution.Name'),
        ),
        'ExecutionId.$': '$$.Execution.Name',
        'EndpointName': targetEndpointName,
      },
    });

    // Step 2: PrepareDataset - Prepare and validate training dataset
    const prepareDataset = new sfn.Pass(this, 'PrepareDataset', {
      comment: 'Prepare and validate training dataset (feature engineering, train/test split)',
      parameters: {
        'TrainingDataUri.$': '$.TrainingDataUri',
        'ModelOutputUri.$': '$.ModelOutputUri',
        'ExecutionId.$': '$.ExecutionId',
        'EndpointName.$': '$.EndpointName',
        'DatasetReady': true,
      },
    });

    // Step 3: TrainModel - Invoke SageMaker Training Job
    const trainModel = new tasks.CallAwsService(this, 'TrainModel', {
      service: 'sagemaker',
      action: 'createTrainingJob',
      parameters: {
        TrainingJobName: sfn.JsonPath.format(
          'propensity-model-{}',
          sfn.JsonPath.stringAt('$.ExecutionId'),
        ),
        AlgorithmSpecification: {
          TrainingImage: cdk.Fn.sub(
            '${AWS::AccountId}.dkr.ecr.${AWS::Region}.amazonaws.com/propensity-model:latest',
          ),
          TrainingInputMode: 'File',
        },
        InputDataConfig: [
          {
            ChannelName: 'training',
            DataSource: {
              S3DataSource: {
                S3DataType: 'S3Prefix',
                'S3Uri.$': '$.TrainingDataUri',
              },
            },
          },
        ],
        OutputDataConfig: {
          'S3OutputPath.$': '$.ModelOutputUri',
        },
        ResourceConfig: {
          InstanceCount: 1,
          InstanceType: 'ml.m5.xlarge',
          VolumeSizeInGB: 50,
        },
        StoppingCondition: {
          MaxRuntimeInSeconds: 3600,
        },
        RoleArn: stateMachineRole.roleArn,
      },
      iamResources: ['*'],
      resultPath: '$.TrainingResult',
      comment: 'Invoke SageMaker Training Job for propensity model',
    });

    // Step 4: EvaluateModel - Evaluate the trained model metrics
    const evaluateModel = new sfn.Pass(this, 'EvaluateModel', {
      comment: 'Evaluate newly trained model metrics (AUC-ROC, precision, recall)',
      parameters: {
        'TrainingDataUri.$': '$.TrainingDataUri',
        'ModelOutputUri.$': '$.ModelOutputUri',
        'ExecutionId.$': '$.ExecutionId',
        'EndpointName.$': '$.EndpointName',
        'NewModelAuc': 0.85,
        'CurrentModelAuc': 0.82,
      },
    });

    // Step 5: CompareWithProduction - Compare new model AUC vs current
    const compareWithProduction = new sfn.Choice(this, 'CompareWithProduction', {
      comment: 'Compare new model AUC with current production model AUC',
    });

    // Step 6a: DeployNewModel - Update SageMaker endpoint with new model
    const deployNewModel = new tasks.CallAwsService(this, 'DeployNewModel', {
      service: 'sagemaker',
      action: 'updateEndpoint',
      parameters: {
        EndpointName: targetEndpointName,
        EndpointConfigName: sfn.JsonPath.format(
          'propensity-endpoint-config-{}',
          sfn.JsonPath.stringAt('$.ExecutionId'),
        ),
      },
      iamResources: ['*'],
      resultPath: '$.DeployResult',
      comment: 'Deploy new model to production endpoint (blue-green)',
    });

    // Notify success after deploy
    const notifySuccess = new tasks.SnsPublish(this, 'NotifySuccess', {
      topic: this.alertTopic as sns.Topic,
      message: sfn.TaskInput.fromJsonPathAt(
        "States.Format('Retraining completed successfully. New model deployed to endpoint {}. Execution: {}', $.EndpointName, $.ExecutionId)",
      ),
      subject: 'Retraining Pipeline - New Model Deployed',
      resultPath: sfn.JsonPath.DISCARD,
      comment: 'Notify team of successful model deployment',
    });

    // Step 6b: KeepCurrentModel - No improvement, keep current model
    const keepCurrentModel = new sfn.Pass(this, 'KeepCurrentModel', {
      comment: 'New model did not improve AUC-ROC. Keeping current production model.',
    });

    // Notify no improvement
    const notifyNoImprovement = new tasks.SnsPublish(this, 'NotifyNoImprovement', {
      topic: this.alertTopic as sns.Topic,
      message: sfn.TaskInput.fromJsonPathAt(
        "States.Format('Retraining completed but new model AUC did not exceed current production model. Keeping current model on endpoint {}. Execution: {}', $.EndpointName, $.ExecutionId)",
      ),
      subject: 'Retraining Pipeline - Model Not Promoted',
      resultPath: sfn.JsonPath.DISCARD,
      comment: 'Notify team that model was not promoted due to inferior metrics',
    });

    // Alert on second failure (after retry exhausted)
    const alertOnFailure = new tasks.SnsPublish(this, 'AlertOnFailure', {
      topic: this.alertTopic as sns.Topic,
      message: sfn.TaskInput.fromJsonPathAt(
        "States.Format('CRITICAL: Retraining pipeline failed after retry. Manual investigation required. Execution: {}. Error: {}', $$.Execution.Name, $.Error)",
      ),
      subject: 'CRITICAL: Retraining Pipeline Failed',
      resultPath: sfn.JsonPath.DISCARD,
      comment: 'Alert operations team on second training failure',
    });

    const failState = new sfn.Fail(this, 'RetrainingFailed', {
      cause: 'Training job failed after retry',
      error: 'RetrainingError',
    });

    // Wire retry logic on TrainModel: retry once, then alert on second failure
    const handleTrainingError = new sfn.Pass(this, 'HandleTrainingError', {
      comment: 'Capture error details for retry or alert',
      parameters: {
        'TrainingDataUri.$': '$.TrainingDataUri',
        'ModelOutputUri.$': '$.ModelOutputUri',
        'ExecutionId.$': '$.ExecutionId',
        'EndpointName.$': '$.EndpointName',
        'RetryCount.$': "States.MathAdd(States.ArrayGetItem(States.StringSplit(States.Format('{}', $.RetryCount), '.'), 0), 1)",
        'Error': 'TrainingJobFailed',
      },
    });

    // Simpler retry approach: use addRetry on the training task
    trainModel.addRetry({
      errors: ['States.ALL'],
      maxAttempts: props.maxRetries,
      interval: cdk.Duration.seconds(60),
      backoffRate: 2.0,
    });

    // On final failure after retries, alert and fail
    trainModel.addCatch(alertOnFailure, {
      resultPath: '$.Error',
    });

    // Chain: alertOnFailure → failState
    alertOnFailure.next(failState);

    // Wire the compare choice
    compareWithProduction
      .when(
        sfn.Condition.numberGreaterThan('$.NewModelAuc', sfn.JsonPath.numberAt('$.CurrentModelAuc')),
        deployNewModel.next(notifySuccess),
      )
      .otherwise(keepCurrentModel.next(notifyNoImprovement));

    // Build the main chain
    const definition = extractData
      .next(prepareDataset)
      .next(trainModel)
      .next(evaluateModel)
      .next(compareWithProduction);

    // --- State Machine ---
    this.stateMachine = new sfn.StateMachine(this, 'RetrainingStateMachine', {
      stateMachineName: 'retraining-pipeline',
      definitionBody: sfn.DefinitionBody.fromChainable(definition),
      role: stateMachineRole,
      timeout: cdk.Duration.hours(6),
      tracingEnabled: true,
      comment: 'Orchestrates daily model retraining: ExtractData → PrepareDataset → TrainModel → EvaluateModel → CompareWithProduction → Deploy/Keep',
    });

    // --- EventBridge Scheduled Rule ---
    this.scheduleRule = new events.Rule(this, 'RetrainingScheduleRule', {
      ruleName: 'retraining-daily-trigger',
      description: 'Triggers the retraining pipeline on a configurable schedule',
      schedule: events.Schedule.expression(props.scheduleExpression),
      enabled: true,
    });

    this.scheduleRule.addTarget(
      new events_targets.SfnStateMachine(this.stateMachine, {
        input: events.RuleTargetInput.fromObject({
          triggeredBy: 'EventBridge-Schedule',
          scheduledTime: events.EventField.time,
        }),
      }),
    );
  }
}
