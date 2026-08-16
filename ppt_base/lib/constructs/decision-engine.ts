import { Construct } from 'constructs';
import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as iam from 'aws-cdk-lib/aws-iam';

/**
 * Props for the DecisionEngine construct.
 */
export interface DecisionEngineProps {
  /** Lambda memory allocation in MB. */
  lambdaMemoryMb: number;
  /** Lambda timeout in seconds. */
  lambdaTimeoutSeconds: number;
  /** Number of provisioned concurrency instances to avoid cold starts. */
  provisionedConcurrency: number;
  /** Maximum reserved concurrency for the Lambda function. */
  reservedConcurrency: number;
  /** API Gateway throttling rate limit (requests per second). */
  apiThrottlingRateLimit: number;
  /** API Gateway throttling burst limit. */
  apiThrottlingBurstLimit: number;
  /** Feature Store table ARN for read access. */
  featureStoreTableArn?: string;
  /** SageMaker endpoint ARN for invoke access. */
  scoringEndpointArn?: string;
  /** Frequency counters table ARN for read/write access. */
  frequencyCountersTableArn?: string;
  /** Campaigns table ARN for read access. */
  campaignsTableArn?: string;
}

/**
 * DecisionEngine construct.
 *
 * Provisions the real-time recommendation engine infrastructure:
 * - API Gateway REST API with POST /recommendations endpoint
 * - Lambda function with provisioned concurrency for low-latency decisions
 * - Throttling and usage plans on API Gateway
 * - IAM permissions for accessing Feature Store, SageMaker, Frequency, and Campaigns
 */
export class DecisionEngine extends Construct {
  /** The Decision Engine Lambda function. */
  public readonly decisionFunction: lambda.Function;

  /** The REST API Gateway for recommendation requests. */
  public readonly api: apigateway.RestApi;

  /** The URL of the API Gateway endpoint. */
  public readonly apiUrl: string;

  constructor(scope: Construct, id: string, props: DecisionEngineProps) {
    super(scope, id);

    // --- Lambda Function: Decision Engine ---
    this.decisionFunction = new lambda.Function(this, 'DecisionFunction', {
      functionName: 'personalized-campaigns-decision-engine',
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromAsset('src/handlers'),
      memorySize: props.lambdaMemoryMb,
      timeout: cdk.Duration.seconds(props.lambdaTimeoutSeconds),
      reservedConcurrentExecutions: props.reservedConcurrency,
      description: 'Decision engine Lambda - selects the optimal offer for each client in real time',
      environment: {
        NODE_OPTIONS: '--enable-source-maps',
      },
    });

    // --- Provisioned Concurrency via Version + Alias ---
    const version = this.decisionFunction.currentVersion;
    const alias = new lambda.Alias(this, 'DecisionFunctionAlias', {
      aliasName: 'live',
      version,
      provisionedConcurrentExecutions: props.provisionedConcurrency,
    });

    // --- REST API Gateway ---
    this.api = new apigateway.RestApi(this, 'DecisionApi', {
      restApiName: 'PersonalizedCampaigns-DecisionEngine',
      description: 'API Gateway for the personalized campaigns decision engine',
      deployOptions: {
        stageName: 'prod',
        throttlingRateLimit: props.apiThrottlingRateLimit,
        throttlingBurstLimit: props.apiThrottlingBurstLimit,
      },
    });

    // --- POST /recommendations route ---
    const recommendationsResource = this.api.root.addResource('recommendations');
    const lambdaIntegration = new apigateway.LambdaIntegration(alias, {
      proxy: true,
    });
    recommendationsResource.addMethod('POST', lambdaIntegration);

    // --- Usage Plan with API Key ---
    const apiKey = this.api.addApiKey('DecisionApiKey', {
      apiKeyName: 'personalized-campaigns-api-key',
      description: 'API key for the personalized campaigns decision engine',
    });

    const usagePlan = this.api.addUsagePlan('DecisionUsagePlan', {
      name: 'PersonalizedCampaigns-UsagePlan',
      description: 'Usage plan for the decision engine API',
      throttle: {
        rateLimit: props.apiThrottlingRateLimit,
        burstLimit: props.apiThrottlingBurstLimit,
      },
      apiStages: [
        {
          api: this.api,
          stage: this.api.deploymentStage,
        },
      ],
    });

    usagePlan.addApiKey(apiKey);

    // --- IAM Permissions ---

    // Grant Lambda read access to Feature Store table
    if (props.featureStoreTableArn) {
      this.decisionFunction.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: [
            'dynamodb:GetItem',
            'dynamodb:Query',
            'dynamodb:BatchGetItem',
          ],
          resources: [props.featureStoreTableArn, `${props.featureStoreTableArn}/index/*`],
        }),
      );
    }

    // Grant Lambda read access to Campaigns table
    if (props.campaignsTableArn) {
      this.decisionFunction.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: [
            'dynamodb:GetItem',
            'dynamodb:Query',
            'dynamodb:BatchGetItem',
            'dynamodb:Scan',
          ],
          resources: [props.campaignsTableArn, `${props.campaignsTableArn}/index/*`],
        }),
      );
    }

    // Grant Lambda invoke access to SageMaker endpoint
    if (props.scoringEndpointArn) {
      this.decisionFunction.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ['sagemaker:InvokeEndpoint'],
          resources: [props.scoringEndpointArn],
        }),
      );
    }

    // Grant Lambda read/write access to Frequency counters table
    if (props.frequencyCountersTableArn) {
      this.decisionFunction.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: [
            'dynamodb:GetItem',
            'dynamodb:Query',
            'dynamodb:PutItem',
            'dynamodb:UpdateItem',
            'dynamodb:BatchGetItem',
          ],
          resources: [props.frequencyCountersTableArn, `${props.frequencyCountersTableArn}/index/*`],
        }),
      );
    }

    // --- Expose API URL ---
    this.apiUrl = this.api.url;
  }
}
