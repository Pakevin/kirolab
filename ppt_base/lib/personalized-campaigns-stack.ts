import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import {
  IngestionPipeline,
  FeatureStore,
  ScoringPlatform,
  DecisionEngine,
  FrequencyService,
  CampaignManagement,
  Interactions,
  RetrainingPipeline,
  Observability,
} from './constructs';

/**
 * Main stack for the Personalized Campaigns Engine.
 *
 * This stack composes all sub-constructs and wires them together:
 * - Ingestion Pipeline (Kinesis + Lambda + DLQ)
 * - Feature Store (DynamoDB)
 * - Scoring Platform (SageMaker)
 * - Decision Engine (Lambda + API Gateway)
 * - Frequency Service (DynamoDB)
 * - Campaign Management (DynamoDB + API)
 * - Interactions (DynamoDB + S3 data lake)
 * - Retraining Pipeline (Step Functions + EventBridge)
 * - Observability (CloudWatch + SNS)
 */
export class PersonalizedCampaignsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // --- Tags ---
    cdk.Tags.of(this).add('Project', 'PersonalizedCampaigns');
    cdk.Tags.of(this).add('Environment', 'development');

    // ===================================================================
    // 1. Observability (instantiate first so alertTopicArn is available)
    // ===================================================================
    const observability = new Observability(this, 'Observability', {
      metricsNamespace: 'PersonalizedCampaigns/DecisionEngine',
      latencyThresholdMs: 300,
      errorRateThresholdPercent: 1,
      alarmEvaluationPeriods: 5,
    });

    // ===================================================================
    // 2. Feature Store
    // ===================================================================
    const featureStore = new FeatureStore(this, 'FeatureStore', {
      pointInTimeRecovery: true,
      ttlAttribute: 'ttl',
      gsiName: 'featureCategory-lastUpdated-index',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // ===================================================================
    // 3. Frequency Service
    // ===================================================================
    const frequencyService = new FrequencyService(this, 'FrequencyService', {
      countersTtlAttribute: 'ttl',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // ===================================================================
    // 4. Campaign Management
    // ===================================================================
    const campaignManagement = new CampaignManagement(this, 'CampaignManagement', {
      pointInTimeRecovery: true,
      statusPriorityGsiName: 'status-priority-index',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // ===================================================================
    // 5. Scoring Platform (SageMaker)
    // ===================================================================
    const scoringPlatform = new ScoringPlatform(this, 'ScoringPlatform', {
      instanceType: 'ml.m5.xlarge',
      minInstanceCount: 2,
      maxInstanceCount: 10,
      targetInvocationsPerInstance: 1000,
      enableShadowVariant: true,
    });

    // ===================================================================
    // 6. Decision Engine (wired to Feature Store, Scoring, Frequency, Campaigns)
    // ===================================================================
    const decisionEngine = new DecisionEngine(this, 'DecisionEngine', {
      lambdaMemoryMb: 512,
      lambdaTimeoutSeconds: 10,
      provisionedConcurrency: 100,
      reservedConcurrency: 1000,
      apiThrottlingRateLimit: 1000,
      apiThrottlingBurstLimit: 2000,
      featureStoreTableArn: featureStore.table.tableArn,
      scoringEndpointArn: scoringPlatform.endpoint.attrEndpointName
        ? `arn:aws:sagemaker:${this.region}:${this.account}:endpoint/${scoringPlatform.endpoint.attrEndpointName}`
        : undefined,
      frequencyCountersTableArn: frequencyService.countersTable.tableArn,
      campaignsTableArn: campaignManagement.campaignsTable.tableArn,
    });

    // Add environment variables to the Decision Engine Lambda for runtime lookups
    decisionEngine.decisionFunction.addEnvironment(
      'FEATURE_STORE_TABLE_NAME',
      featureStore.table.tableName,
    );
    decisionEngine.decisionFunction.addEnvironment(
      'SCORING_ENDPOINT_NAME',
      scoringPlatform.endpoint.attrEndpointName,
    );
    decisionEngine.decisionFunction.addEnvironment(
      'FREQUENCY_COUNTERS_TABLE_NAME',
      frequencyService.countersTable.tableName,
    );
    decisionEngine.decisionFunction.addEnvironment(
      'FREQUENCY_RULES_TABLE_NAME',
      frequencyService.rulesTable.tableName,
    );
    decisionEngine.decisionFunction.addEnvironment(
      'CAMPAIGNS_TABLE_NAME',
      campaignManagement.campaignsTable.tableName,
    );
    decisionEngine.decisionFunction.addEnvironment(
      'METRICS_NAMESPACE',
      observability.metricsNamespace,
    );

    // Grant Decision Engine read access to the FrequencyRules table
    frequencyService.rulesTable.grantReadData(decisionEngine.decisionFunction);

    // ===================================================================
    // 7. Interactions
    // ===================================================================
    const interactions = new Interactions(this, 'Interactions', {
      campaignTimestampGsiName: 'campaignId-timestamp-index',
      glacierTransitionDays: 90,
      expirationDays: 365,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // ===================================================================
    // 8. Ingestion Pipeline (writes to Feature Store, archives to S3)
    // ===================================================================
    const ingestionPipeline = new IngestionPipeline(this, 'IngestionPipeline', {
      shardCount: 10,
      batchSize: 100,
      maxRetries: 3,
      dlqRetentionDays: 14,
      lambdaMemoryMb: 256,
      lambdaTimeoutSeconds: 60,
      featureStoreTableArn: featureStore.table.tableArn,
      rawEventsBucketArn: interactions.dataLakeBucket.bucketArn,
    });

    // Add environment variables to the Ingestion Lambda for runtime lookups
    ingestionPipeline.processorFunction.addEnvironment(
      'FEATURE_STORE_TABLE_NAME',
      featureStore.table.tableName,
    );
    ingestionPipeline.processorFunction.addEnvironment(
      'RAW_EVENTS_BUCKET_NAME',
      interactions.dataLakeBucket.bucketName,
    );
    ingestionPipeline.processorFunction.addEnvironment(
      'KINESIS_STREAM_ARN',
      ingestionPipeline.stream.streamArn,
    );

    // ===================================================================
    // 9. Retraining Pipeline (uses Observability alert topic and Scoring endpoint)
    // ===================================================================
    const retrainingPipeline = new RetrainingPipeline(this, 'RetrainingPipeline', {
      scheduleExpression: 'cron(0 2 * * ? *)',
      maxRetries: 1,
      alertTopicArn: observability.alarmTopic.topicArn,
      targetEndpointName: scoringPlatform.endpoint.attrEndpointName,
    });

    // Grant the retraining pipeline access to the data lake bucket for training data
    interactions.dataLakeBucket.grantRead(retrainingPipeline.stateMachine);

    // ===================================================================
    // Stack Outputs
    // ===================================================================
    new cdk.CfnOutput(this, 'DecisionEngineApiUrl', {
      value: decisionEngine.apiUrl,
      description: 'Decision Engine API Gateway URL',
      exportName: 'PersonalizedCampaigns-ApiUrl',
    });

    new cdk.CfnOutput(this, 'FeatureStoreTableName', {
      value: featureStore.table.tableName,
      description: 'Feature Store DynamoDB table name',
      exportName: 'PersonalizedCampaigns-FeatureStoreTable',
    });

    new cdk.CfnOutput(this, 'IngestionStreamName', {
      value: ingestionPipeline.stream.streamName,
      description: 'Kinesis stream name for client behavior events',
      exportName: 'PersonalizedCampaigns-IngestionStream',
    });

    new cdk.CfnOutput(this, 'ScoringEndpointName', {
      value: scoringPlatform.endpoint.attrEndpointName,
      description: 'SageMaker scoring endpoint name',
      exportName: 'PersonalizedCampaigns-ScoringEndpoint',
    });

    new cdk.CfnOutput(this, 'RetrainingStateMachineArn', {
      value: retrainingPipeline.stateMachine.stateMachineArn,
      description: 'Step Functions state machine ARN for retraining pipeline',
      exportName: 'PersonalizedCampaigns-RetrainingStateMachine',
    });

    new cdk.CfnOutput(this, 'DashboardUrl', {
      value: `https://${this.region}.console.aws.amazon.com/cloudwatch/home?region=${this.region}#dashboards:name=${observability.dashboard.dashboardName}`,
      description: 'CloudWatch Dashboard URL',
      exportName: 'PersonalizedCampaigns-DashboardUrl',
    });
  }
}
