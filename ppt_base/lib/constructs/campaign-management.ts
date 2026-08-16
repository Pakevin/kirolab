import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import { Construct } from 'constructs';

/**
 * Props for the CampaignManagement construct.
 */
export interface CampaignManagementProps {
  /** Enable point-in-time recovery for the campaigns table. */
  pointInTimeRecovery: boolean;
  /** Name of the GSI for querying active campaigns by priority. */
  statusPriorityGsiName: string;
  /** Optional removal policy for dev/test environments. */
  removalPolicy?: cdk.RemovalPolicy;
}

/**
 * CampaignManagement construct.
 *
 * Provisions the campaign storage and management infrastructure:
 * - DynamoDB Campaigns table (PK=campaignId) with on-demand billing
 * - GSI (status-priority-index) for querying active campaigns sorted by priority
 * - Point-in-time recovery for data protection
 */
export class CampaignManagement extends Construct {
  /** The campaigns DynamoDB table. */
  public readonly campaignsTable: dynamodb.Table;

  constructor(scope: Construct, id: string, props: CampaignManagementProps) {
    super(scope, id);

    // Create Campaigns DynamoDB table (PK=campaignId, on-demand billing, PITR)
    this.campaignsTable = new dynamodb.Table(this, 'CampaignsTable', {
      partitionKey: {
        name: 'campaignId',
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecovery: props.pointInTimeRecovery,
      removalPolicy: props.removalPolicy ?? cdk.RemovalPolicy.RETAIN,
    });

    // Create GSI (status-priority-index) for querying active campaigns sorted by priority
    this.campaignsTable.addGlobalSecondaryIndex({
      indexName: props.statusPriorityGsiName,
      partitionKey: {
        name: 'status',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'priority',
        type: dynamodb.AttributeType.NUMBER,
      },
    });
  }
}
