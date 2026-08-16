import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

/**
 * Props for the Interactions construct.
 */
export interface InteractionsProps {
  /** Name of the GSI for querying interactions by campaign and timestamp. */
  campaignTimestampGsiName: string;
  /** Number of days before transitioning interaction data to Glacier storage. */
  glacierTransitionDays: number;
  /** Number of days before expiring interaction data from the bucket. */
  expirationDays: number;
  /** Optional removal policy for dev/test environments. */
  removalPolicy?: cdk.RemovalPolicy;
}

/**
 * Interactions construct.
 *
 * Provisions the interaction tracking and metrics pipeline infrastructure:
 * - DynamoDB Interactions table (PK=interactionId, SK=clientId-timestamp) with on-demand billing
 * - GSI (campaignId-timestamp-index) for querying metrics per campaign
 * - S3 bucket for interaction data lake with lifecycle rules (Glacier transition + expiration)
 */
export class Interactions extends Construct {
  /** The DynamoDB table for storing interaction events. */
  public readonly interactionsTable: dynamodb.Table;

  /** The S3 bucket for the interaction data lake. */
  public readonly dataLakeBucket: s3.Bucket;

  constructor(scope: Construct, id: string, props: InteractionsProps) {
    super(scope, id);

    // Create Interactions DynamoDB table (PK=interactionId, SK=clientId-timestamp, on-demand billing)
    this.interactionsTable = new dynamodb.Table(this, 'InteractionsTable', {
      partitionKey: {
        name: 'interactionId',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'clientId-timestamp',
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: props.removalPolicy ?? cdk.RemovalPolicy.RETAIN,
    });

    // Create GSI (campaignId-timestamp-index) for querying metrics per campaign
    this.interactionsTable.addGlobalSecondaryIndex({
      indexName: props.campaignTimestampGsiName,
      partitionKey: {
        name: 'campaignId',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'timestamp',
        type: dynamodb.AttributeType.STRING,
      },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // Create S3 bucket for interaction data lake with lifecycle rules
    this.dataLakeBucket = new s3.Bucket(this, 'InteractionDataLakeBucket', {
      removalPolicy: props.removalPolicy ?? cdk.RemovalPolicy.RETAIN,
      autoDeleteObjects: props.removalPolicy === cdk.RemovalPolicy.DESTROY,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      versioned: false,
      lifecycleRules: [
        {
          id: 'TransitionToGlacierAndExpire',
          enabled: true,
          transitions: [
            {
              storageClass: s3.StorageClass.GLACIER,
              transitionAfter: cdk.Duration.days(props.glacierTransitionDays),
            },
          ],
          expiration: cdk.Duration.days(props.expirationDays),
        },
      ],
    });
  }
}
