import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import { Construct } from 'constructs';

/**
 * Props for the FeatureStore construct.
 */
export interface FeatureStoreProps {
  /** Enable point-in-time recovery for the table. */
  pointInTimeRecovery: boolean;
  /** TTL attribute name for auto-expiring session features. */
  ttlAttribute: string;
  /** Name of the GSI for batch queries by feature category and last updated. */
  gsiName: string;
  /** Optional removal policy for dev/test environments. */
  removalPolicy?: cdk.RemovalPolicy;
}

/**
 * FeatureStore construct.
 *
 * Provisions the online Feature Store infrastructure:
 * - DynamoDB table (PK=clientId, SK=featureCategory) with on-demand billing
 * - GSI for batch queries by featureCategory and lastUpdated
 * - TTL configuration for session feature auto-expiration
 * - Point-in-time recovery for data protection
 */
export class FeatureStore extends Construct {
  /** The DynamoDB table backing the Feature Store. */
  public readonly table: dynamodb.Table;

  constructor(scope: Construct, id: string, props: FeatureStoreProps) {
    super(scope, id);

    // Create DynamoDB table with PK=clientId, SK=featureCategory, on-demand billing
    this.table = new dynamodb.Table(this, 'FeatureStoreTable', {
      partitionKey: {
        name: 'clientId',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'featureCategory',
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecovery: props.pointInTimeRecovery,
      timeToLiveAttribute: props.ttlAttribute,
      removalPolicy: props.removalPolicy ?? cdk.RemovalPolicy.RETAIN,
    });

    // Create GSI for batch queries by featureCategory and lastUpdated
    this.table.addGlobalSecondaryIndex({
      indexName: props.gsiName,
      partitionKey: {
        name: 'featureCategory',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'lastUpdated',
        type: dynamodb.AttributeType.STRING,
      },
      projectionType: dynamodb.ProjectionType.ALL,
    });
  }
}
