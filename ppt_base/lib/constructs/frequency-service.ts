import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import { Construct } from 'constructs';

/**
 * Props for the FrequencyService construct.
 */
export interface FrequencyServiceProps {
  /** TTL attribute name for auto-expiring frequency counters. */
  countersTtlAttribute: string;
  /** Optional removal policy for dev/test environments. */
  removalPolicy?: cdk.RemovalPolicy;
}

/**
 * FrequencyService construct.
 *
 * Provisions the frequency capping infrastructure:
 * - DynamoDB FrequencyCounters table (PK=clientId, SK=counterKey) with TTL for period auto-expiration
 * - DynamoDB FrequencyRules table (PK=ruleId) for configuring per-category limits
 * - Both tables use on-demand billing for variable load patterns
 */
export class FrequencyService extends Construct {
  /** The FrequencyCounters DynamoDB table. */
  public readonly countersTable: dynamodb.Table;

  /** The FrequencyRules DynamoDB table. */
  public readonly rulesTable: dynamodb.Table;

  constructor(scope: Construct, id: string, props: FrequencyServiceProps) {
    super(scope, id);

    // FrequencyCounters table: tracks per-client offer counts per category and period.
    // PK=clientId, SK=counterKey (e.g., 'credit#daily')
    // TTL enables automatic expiration when the period ends.
    this.countersTable = new dynamodb.Table(this, 'FrequencyCounters', {
      partitionKey: { name: 'clientId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'counterKey', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: props.countersTtlAttribute,
      removalPolicy: props.removalPolicy ?? cdk.RemovalPolicy.RETAIN,
    });

    // FrequencyRules table: stores frequency rule configurations per category.
    // PK=ruleId
    this.rulesTable = new dynamodb.Table(this, 'FrequencyRules', {
      partitionKey: { name: 'ruleId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: props.removalPolicy ?? cdk.RemovalPolicy.RETAIN,
    });
  }
}
