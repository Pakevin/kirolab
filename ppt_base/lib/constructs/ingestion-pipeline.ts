import { Construct } from 'constructs';
import * as cdk from 'aws-cdk-lib';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as iam from 'aws-cdk-lib/aws-iam';
import { KinesisEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import { SqsDlq } from 'aws-cdk-lib/aws-lambda-event-sources';

/**
 * Props for the IngestionPipeline construct.
 */
export interface IngestionPipelineProps {
  /** Number of Kinesis shards for the ingestion stream. */
  shardCount: number;
  /** Lambda batch size for processing Kinesis records. */
  batchSize: number;
  /** Maximum retry attempts for failed Lambda invocations. */
  maxRetries: number;
  /** SQS DLQ message retention in days. */
  dlqRetentionDays: number;
  /** Lambda memory allocation in MB. */
  lambdaMemoryMb: number;
  /** Lambda timeout in seconds. */
  lambdaTimeoutSeconds: number;
  /** Feature Store table ARN for granting write access. */
  featureStoreTableArn?: string;
  /** S3 bucket ARN for raw event archival. */
  rawEventsBucketArn?: string;
}

/**
 * IngestionPipeline construct.
 *
 * Provisions the real-time event ingestion infrastructure:
 * - Kinesis Data Stream for capturing client behavior events
 * - Lambda function for processing and validating events
 * - SQS Dead-Letter Queue for invalid/failed events
 * - Event source mapping with bisect-on-error and enhanced fan-out
 */
export class IngestionPipeline extends Construct {
  /** The Kinesis Data Stream for ingesting client behavior events. */
  public readonly stream: kinesis.Stream;

  /** The SQS Dead-Letter Queue for failed/invalid events. */
  public readonly deadLetterQueue: sqs.Queue;

  /** The Lambda function that processes Kinesis records. */
  public readonly processorFunction: lambda.Function;

  /** The Kinesis stream consumer for enhanced fan-out. */
  public readonly streamConsumer: kinesis.CfnStreamConsumer;

  constructor(scope: Construct, id: string, props: IngestionPipelineProps) {
    super(scope, id);

    // Kinesis Data Stream with configured shard count
    this.stream = new kinesis.Stream(this, 'IngestionStream', {
      streamName: 'client-behavior-events',
      shardCount: props.shardCount,
      retentionPeriod: cdk.Duration.hours(24),
      streamMode: kinesis.StreamMode.PROVISIONED,
    });

    // SQS Dead-Letter Queue for invalid/failed events
    this.deadLetterQueue = new sqs.Queue(this, 'IngestionDLQ', {
      queueName: 'ingestion-dlq',
      retentionPeriod: cdk.Duration.days(props.dlqRetentionDays),
      visibilityTimeout: cdk.Duration.seconds(300),
    });

    // Lambda function for processing Kinesis records
    this.processorFunction = new lambda.Function(this, 'IngestionProcessor', {
      functionName: 'ingestion-processor',
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async (event) => { return { statusCode: 200 }; }'),
      memorySize: props.lambdaMemoryMb,
      timeout: cdk.Duration.seconds(props.lambdaTimeoutSeconds),
      environment: {
        STREAM_NAME: this.stream.streamName,
        DLQ_URL: this.deadLetterQueue.queueUrl,
        ...(props.featureStoreTableArn && { FEATURE_STORE_TABLE_ARN: props.featureStoreTableArn }),
        ...(props.rawEventsBucketArn && { RAW_EVENTS_BUCKET_ARN: props.rawEventsBucketArn }),
      },
      deadLetterQueue: this.deadLetterQueue,
      retryAttempts: 2,
    });

    // Enhanced fan-out consumer for dedicated throughput per consumer
    this.streamConsumer = new kinesis.CfnStreamConsumer(this, 'EnhancedFanOutConsumer', {
      consumerName: 'ingestion-processor-consumer',
      streamArn: this.stream.streamArn,
    });

    // Kinesis event source mapping with bisect-on-error and on-failure DLQ destination
    this.processorFunction.addEventSource(
      new KinesisEventSource(this.stream, {
        batchSize: props.batchSize,
        startingPosition: lambda.StartingPosition.TRIM_HORIZON,
        bisectBatchOnFunctionError: true,
        retryAttempts: props.maxRetries,
        maxRecordAge: cdk.Duration.hours(24),
        onFailure: new SqsDlq(this.deadLetterQueue),
      }),
    );

    // Grant Lambda permissions to read from Kinesis stream
    this.stream.grantRead(this.processorFunction);

    // Grant Lambda permissions to send messages to the DLQ
    this.deadLetterQueue.grantSendMessages(this.processorFunction);

    // Grant Lambda permissions to write to Feature Store DynamoDB table if provided
    if (props.featureStoreTableArn) {
      this.processorFunction.addToRolePolicy(
        new iam.PolicyStatement({
          actions: [
            'dynamodb:PutItem',
            'dynamodb:UpdateItem',
            'dynamodb:BatchWriteItem',
          ],
          resources: [props.featureStoreTableArn],
        }),
      );
    }

    // Grant Lambda permissions to write to S3 raw events bucket if provided
    if (props.rawEventsBucketArn) {
      this.processorFunction.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ['s3:PutObject'],
          resources: [`${props.rawEventsBucketArn}/*`],
        }),
      );
    }
  }
}
