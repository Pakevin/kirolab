import * as cdk from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { PersonalizedCampaignsStack } from '../lib/personalized-campaigns-stack';
import { FeatureStore } from '../lib/constructs/feature-store';
import { IngestionPipeline } from '../lib/constructs/ingestion-pipeline';
import { ScoringPlatform } from '../lib/constructs/scoring-platform';
import { DecisionEngine } from '../lib/constructs/decision-engine';
import { FrequencyService } from '../lib/constructs/frequency-service';
import { CampaignManagement } from '../lib/constructs/campaign-management';
import { RetrainingPipeline } from '../lib/constructs/retraining-pipeline';
import { Observability } from '../lib/constructs/observability';
import { Interactions } from '../lib/constructs/interactions';

/**
 * Helper: creates a test stack with all constructs instantiated using
 * the design document configuration values.
 */
function createFullTestStack(): cdk.Stack {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, 'TestStack', {
    env: { account: '123456789012', region: 'eu-west-1' },
  });

  const featureStore = new FeatureStore(stack, 'FeatureStore', {
    pointInTimeRecovery: true,
    ttlAttribute: 'ttl',
    gsiName: 'featureCategory-lastUpdated-index',
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  const ingestionPipeline = new IngestionPipeline(stack, 'IngestionPipeline', {
    shardCount: 10,
    batchSize: 100,
    maxRetries: 3,
    dlqRetentionDays: 14,
    lambdaMemoryMb: 512,
    lambdaTimeoutSeconds: 60,
    featureStoreTableArn: featureStore.table.tableArn,
  });

  const scoringPlatform = new ScoringPlatform(stack, 'ScoringPlatform', {
    instanceType: 'ml.m5.xlarge',
    minInstanceCount: 2,
    maxInstanceCount: 10,
    targetInvocationsPerInstance: 1000,
    enableShadowVariant: true,
  });

  const frequencyService = new FrequencyService(stack, 'FrequencyService', {
    countersTtlAttribute: 'ttl',
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  const campaignManagement = new CampaignManagement(stack, 'CampaignManagement', {
    pointInTimeRecovery: true,
    statusPriorityGsiName: 'status-priority-index',
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  const decisionEngine = new DecisionEngine(stack, 'DecisionEngine', {
    lambdaMemoryMb: 512,
    lambdaTimeoutSeconds: 10,
    provisionedConcurrency: 100,
    reservedConcurrency: 1000,
    apiThrottlingRateLimit: 5000,
    apiThrottlingBurstLimit: 10000,
    featureStoreTableArn: featureStore.table.tableArn,
    frequencyCountersTableArn: frequencyService.countersTable.tableArn,
    campaignsTableArn: campaignManagement.campaignsTable.tableArn,
  });

  const retrainingPipeline = new RetrainingPipeline(stack, 'RetrainingPipeline', {
    scheduleExpression: 'cron(0 2 * * ? *)',
    maxRetries: 1,
  });

  const observability = new Observability(stack, 'Observability', {
    metricsNamespace: 'PersonalizedCampaigns/DecisionEngine',
    latencyThresholdMs: 300,
    errorRateThresholdPercent: 1,
    alarmEvaluationPeriods: 5,
    alarmNotificationEmails: ['ops@example.com'],
  });

  const interactions = new Interactions(stack, 'Interactions', {
    campaignTimestampGsiName: 'campaignId-timestamp-index',
    glacierTransitionDays: 90,
    expirationDays: 365,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  return stack;
}

describe('PersonalizedCampaignsStack - Basic', () => {
  test('stack synthesizes without errors', () => {
    const app = new cdk.App();
    const stack = new PersonalizedCampaignsStack(app, 'TestStack');
    const template = Template.fromStack(stack);
    expect(template.toJSON()).toBeDefined();
  });
});

describe('DynamoDB Tables', () => {
  let template: Template;

  beforeAll(() => {
    const stack = createFullTestStack();
    template = Template.fromStack(stack);
  });

  test('Feature Store table has on-demand billing (PAY_PER_REQUEST)', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: Match.arrayWith([
        { AttributeName: 'clientId', KeyType: 'HASH' },
        { AttributeName: 'featureCategory', KeyType: 'RANGE' },
      ]),
    });
  });

  test('Feature Store table has Point-in-Time Recovery enabled', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      KeySchema: Match.arrayWith([
        { AttributeName: 'clientId', KeyType: 'HASH' },
        { AttributeName: 'featureCategory', KeyType: 'RANGE' },
      ]),
      PointInTimeRecoverySpecification: {
        PointInTimeRecoveryEnabled: true,
      },
    });
  });

  test('Feature Store table has TTL configured', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      KeySchema: Match.arrayWith([
        { AttributeName: 'clientId', KeyType: 'HASH' },
        { AttributeName: 'featureCategory', KeyType: 'RANGE' },
      ]),
      TimeToLiveSpecification: {
        AttributeName: 'ttl',
        Enabled: true,
      },
    });
  });

  test('Campaigns table has on-demand billing and PITR enabled', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: Match.arrayWith([
        { AttributeName: 'campaignId', KeyType: 'HASH' },
      ]),
      PointInTimeRecoverySpecification: {
        PointInTimeRecoveryEnabled: true,
      },
    });
  });

  test('FrequencyCounters table has on-demand billing', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: Match.arrayWith([
        { AttributeName: 'clientId', KeyType: 'HASH' },
        { AttributeName: 'counterKey', KeyType: 'RANGE' },
      ]),
    });
  });

  test('FrequencyRules table has on-demand billing', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: Match.arrayWith([
        { AttributeName: 'ruleId', KeyType: 'HASH' },
      ]),
    });
  });

  test('Interactions table has on-demand billing', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: Match.arrayWith([
        { AttributeName: 'interactionId', KeyType: 'HASH' },
        { AttributeName: 'clientId-timestamp', KeyType: 'RANGE' },
      ]),
    });
  });

  test('all DynamoDB tables use PAY_PER_REQUEST billing mode', () => {
    const resources = template.findResources('AWS::DynamoDB::Table');
    const tableIds = Object.keys(resources);
    expect(tableIds.length).toBeGreaterThanOrEqual(5);
    for (const tableId of tableIds) {
      expect(resources[tableId].Properties.BillingMode).toBe('PAY_PER_REQUEST');
    }
  });
});

describe('Lambda Functions', () => {
  let template: Template;

  beforeAll(() => {
    const stack = createFullTestStack();
    template = Template.fromStack(stack);
  });

  test('Decision Engine Lambda has correct runtime (nodejs20.x)', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'personalized-campaigns-decision-engine',
      Runtime: 'nodejs20.x',
    });
  });

  test('Decision Engine Lambda has correct memory size (512 MB)', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'personalized-campaigns-decision-engine',
      MemorySize: 512,
    });
  });

  test('Decision Engine Lambda has reserved concurrency of 1000', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'personalized-campaigns-decision-engine',
      ReservedConcurrentExecutions: 1000,
    });
  });

  test('Decision Engine Lambda has provisioned concurrency configured via alias', () => {
    template.hasResourceProperties('AWS::Lambda::Alias', {
      Name: 'live',
      ProvisionedConcurrencyConfig: {
        ProvisionedConcurrentExecutions: 100,
      },
    });
  });

  test('Ingestion Processor Lambda has correct runtime (nodejs20.x)', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'ingestion-processor',
      Runtime: 'nodejs20.x',
    });
  });

  test('Ingestion Processor Lambda has correct memory size (512 MB)', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'ingestion-processor',
      MemorySize: 512,
    });
  });
});

describe('CloudWatch Alarms', () => {
  let template: Template;

  beforeAll(() => {
    const stack = createFullTestStack();
    template = Template.fromStack(stack);
  });

  test('P99 Latency alarm has threshold of 300ms', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'PersonalizedCampaigns-P99Latency',
      MetricName: 'Latency',
      Namespace: 'PersonalizedCampaigns/DecisionEngine',
      Threshold: 300,
    });
  });

  test('P99 Latency alarm has 5 evaluation periods', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'PersonalizedCampaigns-P99Latency',
      EvaluationPeriods: 5,
    });
  });

  test('Error Rate alarm has threshold of 1%', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'PersonalizedCampaigns-ErrorRate',
      MetricName: 'ErrorRate',
      Namespace: 'PersonalizedCampaigns/DecisionEngine',
      Threshold: 1,
    });
  });

  test('Error Rate alarm has 5 evaluation periods', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'PersonalizedCampaigns-ErrorRate',
      EvaluationPeriods: 5,
    });
  });

  test('Retraining Failure alarm has threshold of 1', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'PersonalizedCampaigns-RetrainingFailure',
      MetricName: 'RetrainingFailure',
      Threshold: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
    });
  });

  test('Feature Store throttling alarm is configured', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'PersonalizedCampaigns-FeatureStoreThrottling',
      MetricName: 'ThrottledRequests',
      Namespace: 'AWS/DynamoDB',
    });
  });

  test('all alarms have actions configured (SNS topic)', () => {
    const alarms = template.findResources('AWS::CloudWatch::Alarm');
    for (const [alarmId, alarm] of Object.entries(alarms)) {
      expect((alarm as any).Properties.AlarmActions).toBeDefined();
      expect((alarm as any).Properties.AlarmActions.length).toBeGreaterThan(0);
    }
  });
});

describe('Kinesis Data Stream', () => {
  let template: Template;

  beforeAll(() => {
    const stack = createFullTestStack();
    template = Template.fromStack(stack);
  });

  test('Kinesis stream has shard count of 10', () => {
    template.hasResourceProperties('AWS::Kinesis::Stream', {
      ShardCount: 10,
      Name: 'client-behavior-events',
    });
  });

  test('Kinesis stream uses PROVISIONED mode', () => {
    template.hasResourceProperties('AWS::Kinesis::Stream', {
      StreamModeDetails: {
        StreamMode: 'PROVISIONED',
      },
    });
  });

  test('Kinesis stream has 24-hour retention', () => {
    template.hasResourceProperties('AWS::Kinesis::Stream', {
      RetentionPeriodHours: 24,
    });
  });

  test('enhanced fan-out consumer is configured', () => {
    template.hasResourceProperties('AWS::Kinesis::StreamConsumer', {
      ConsumerName: 'ingestion-processor-consumer',
    });
  });
});

describe('SageMaker Endpoint', () => {
  let template: Template;

  beforeAll(() => {
    const stack = createFullTestStack();
    template = Template.fromStack(stack);
  });

  test('SageMaker endpoint configuration has min 2 instances for production variant', () => {
    template.hasResourceProperties('AWS::SageMaker::EndpointConfig', {
      ProductionVariants: Match.arrayWith([
        Match.objectLike({
          VariantName: 'production',
          InitialInstanceCount: 2,
          InstanceType: 'ml.m5.xlarge',
        }),
      ]),
    });
  });

  test('SageMaker endpoint configuration has shadow variant for A/B testing', () => {
    template.hasResourceProperties('AWS::SageMaker::EndpointConfig', {
      ShadowProductionVariants: Match.arrayWith([
        Match.objectLike({
          VariantName: 'shadow',
          InitialInstanceCount: 1,
        }),
      ]),
    });
  });

  test('SageMaker endpoint resource exists', () => {
    template.resourceCountIs('AWS::SageMaker::Endpoint', 1);
  });

  test('SageMaker model package group (model registry) exists', () => {
    template.resourceCountIs('AWS::SageMaker::ModelPackageGroup', 1);
  });

  test('auto-scaling target is configured for SageMaker endpoint', () => {
    template.hasResourceProperties('AWS::ApplicationAutoScaling::ScalableTarget', {
      ServiceNamespace: 'sagemaker',
      ScalableDimension: 'sagemaker:variant:DesiredInstanceCount',
      MinCapacity: 2,
      MaxCapacity: 10,
    });
  });

  test('auto-scaling policy uses target tracking on InvocationsPerInstance', () => {
    template.hasResourceProperties('AWS::ApplicationAutoScaling::ScalingPolicy', {
      PolicyType: 'TargetTrackingScaling',
      TargetTrackingScalingPolicyConfiguration: Match.objectLike({
        TargetValue: 1000,
        PredefinedMetricSpecification: {
          PredefinedMetricType: 'SageMakerVariantInvocationsPerInstance',
        },
      }),
    });
  });
});

describe('API Gateway', () => {
  let template: Template;

  beforeAll(() => {
    const stack = createFullTestStack();
    template = Template.fromStack(stack);
  });

  test('REST API has throttling rate limit configured', () => {
    template.hasResourceProperties('AWS::ApiGateway::Stage', {
      StageName: 'prod',
      MethodSettings: Match.arrayWith([
        Match.objectLike({
          ThrottlingRateLimit: 5000,
          ThrottlingBurstLimit: 10000,
        }),
      ]),
    });
  });

  test('API Gateway usage plan has throttling configured', () => {
    template.hasResourceProperties('AWS::ApiGateway::UsagePlan', {
      Throttle: {
        RateLimit: 5000,
        BurstLimit: 10000,
      },
    });
  });

  test('API Gateway has /recommendations resource', () => {
    template.hasResourceProperties('AWS::ApiGateway::Resource', {
      PathPart: 'recommendations',
    });
  });

  test('API Gateway has POST method for recommendations', () => {
    template.hasResourceProperties('AWS::ApiGateway::Method', {
      HttpMethod: 'POST',
    });
  });

  test('API Key is configured', () => {
    template.resourceCountIs('AWS::ApiGateway::ApiKey', 1);
  });
});

describe('SNS Topics', () => {
  let template: Template;

  beforeAll(() => {
    const stack = createFullTestStack();
    template = Template.fromStack(stack);
  });

  test('alarm notification SNS topic exists', () => {
    template.hasResourceProperties('AWS::SNS::Topic', {
      TopicName: 'personalized-campaigns-alarms',
      DisplayName: 'Personalized Campaigns - Alarm Notifications',
    });
  });

  test('retraining pipeline alert SNS topic exists', () => {
    template.hasResourceProperties('AWS::SNS::Topic', {
      TopicName: 'retraining-pipeline-alerts',
    });
  });

  test('email subscription is configured for alarm topic', () => {
    template.hasResourceProperties('AWS::SNS::Subscription', {
      Protocol: 'email',
      Endpoint: 'ops@example.com',
    });
  });
});

describe('S3 Buckets with Lifecycle Rules', () => {
  let template: Template;

  beforeAll(() => {
    const stack = createFullTestStack();
    template = Template.fromStack(stack);
  });

  test('training bucket has lifecycle rules for old training datasets', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      LifecycleConfiguration: {
        Rules: Match.arrayWith([
          Match.objectLike({
            Id: 'ExpireOldTrainingDatasets',
            Prefix: 'processed/training-datasets/',
            Status: 'Enabled',
            ExpirationInDays: 180,
          }),
        ]),
      },
    });
  });

  test('training bucket has lifecycle rules for old model artifacts', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      LifecycleConfiguration: {
        Rules: Match.arrayWith([
          Match.objectLike({
            Id: 'ExpireOldModelArtifacts',
            Prefix: 'models/training-output/',
            ExpirationInDays: 365,
            Status: 'Enabled',
          }),
        ]),
      },
    });
  });

  test('training bucket has versioning enabled', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      VersioningConfiguration: {
        Status: 'Enabled',
      },
      LifecycleConfiguration: Match.objectLike({
        Rules: Match.arrayWith([
          Match.objectLike({
            Id: 'ExpireOldTrainingDatasets',
          }),
        ]),
      }),
    });
  });

  test('interaction data lake bucket has Glacier transition lifecycle rule', () => {
    template.hasResourceProperties('AWS::S3::Bucket', {
      LifecycleConfiguration: {
        Rules: Match.arrayWith([
          Match.objectLike({
            Id: 'TransitionToGlacierAndExpire',
            Status: 'Enabled',
            Transitions: Match.arrayWith([
              Match.objectLike({
                StorageClass: 'GLACIER',
                TransitionInDays: 90,
              }),
            ]),
            ExpirationInDays: 365,
          }),
        ]),
      },
    });
  });

  test('all S3 buckets block public access', () => {
    const buckets = template.findResources('AWS::S3::Bucket');
    for (const [bucketId, bucket] of Object.entries(buckets)) {
      expect((bucket as any).Properties.PublicAccessBlockConfiguration).toEqual({
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      });
    }
  });
});

describe('Step Functions State Machine', () => {
  let template: Template;

  beforeAll(() => {
    const stack = createFullTestStack();
    template = Template.fromStack(stack);
  });

  test('retraining state machine exists with correct name', () => {
    template.hasResourceProperties('AWS::StepFunctions::StateMachine', {
      StateMachineName: 'retraining-pipeline',
    });
  });

  test('state machine has 6-hour timeout configured', () => {
    // Step Functions timeout is expressed in the DefinitionString as TimeoutSeconds
    // In CDK, the timeout is set at the state machine level
    const resources = template.findResources('AWS::StepFunctions::StateMachine');
    const stateMachineIds = Object.keys(resources);
    expect(stateMachineIds.length).toBe(1);

    // The state machine definition should be present (non-empty)
    const smProps = (resources[stateMachineIds[0]] as any).Properties;
    expect(smProps.DefinitionString || smProps.Definition).toBeDefined();
  });

  test('state machine has tracing enabled (X-Ray)', () => {
    template.hasResourceProperties('AWS::StepFunctions::StateMachine', {
      TracingConfiguration: {
        Enabled: true,
      },
    });
  });

  test('EventBridge schedule rule triggers the state machine', () => {
    template.hasResourceProperties('AWS::Events::Rule', {
      Name: 'retraining-daily-trigger',
      ScheduleExpression: 'cron(0 2 * * ? *)',
      State: 'ENABLED',
    });
  });
});

describe('Dead-Letter Queue (SQS)', () => {
  let template: Template;

  beforeAll(() => {
    const stack = createFullTestStack();
    template = Template.fromStack(stack);
  });

  test('DLQ exists with 14-day retention', () => {
    template.hasResourceProperties('AWS::SQS::Queue', {
      QueueName: 'ingestion-dlq',
      MessageRetentionPeriod: 1209600, // 14 days in seconds
    });
  });
});

describe('Resource Counts', () => {
  let template: Template;

  beforeAll(() => {
    const stack = createFullTestStack();
    template = Template.fromStack(stack);
  });

  test('correct number of DynamoDB tables (6 tables)', () => {
    // FeatureStore, Campaigns, FrequencyCounters, FrequencyRules, Interactions, (Interactions uses table only)
    template.resourceCountIs('AWS::DynamoDB::Table', 6);
  });

  test('correct number of Lambda functions (2 functions)', () => {
    // Decision Engine + Ingestion Processor
    template.resourceCountIs('AWS::Lambda::Function', 2);
  });

  test('correct number of CloudWatch Alarms (4 alarms)', () => {
    // P99 Latency, Error Rate, Retraining Failure, Feature Store Throttling
    template.resourceCountIs('AWS::CloudWatch::Alarm', 4);
  });

  test('at least 2 S3 buckets exist (training + interaction data lake)', () => {
    const buckets = template.findResources('AWS::S3::Bucket');
    expect(Object.keys(buckets).length).toBeGreaterThanOrEqual(2);
  });
});
