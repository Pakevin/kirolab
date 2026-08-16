import { Construct } from 'constructs';
import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sns_subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as cloudwatch_actions from 'aws-cdk-lib/aws-cloudwatch-actions';

/**
 * Props for the Observability construct.
 */
export interface ObservabilityProps {
  /** CloudWatch metrics namespace for the decision engine. */
  metricsNamespace: string;
  /** P99 latency threshold in milliseconds for alarm trigger. */
  latencyThresholdMs: number;
  /** Error rate percentage threshold for alarm trigger. */
  errorRateThresholdPercent: number;
  /** Evaluation periods (in data points) for CloudWatch alarms. */
  alarmEvaluationPeriods: number;
  /** Email addresses for alarm notification subscriptions. */
  alarmNotificationEmails?: string[];
  /** Lambda function name to monitor (for metric filters). */
  decisionEngineFunctionName?: string;
}

/**
 * Observability construct.
 *
 * Provisions the monitoring and alerting infrastructure:
 * - CloudWatch custom metrics namespace (PersonalizedCampaigns/DecisionEngine)
 * - CloudWatch Alarms: P99 latency, error rate, retraining failure, Feature Store throttling
 * - CloudWatch Dashboard with key operational metrics panels
 * - SNS topics for alarm notifications
 */
export class Observability extends Construct {
  /** SNS topic for alarm notifications. */
  public readonly alarmTopic: sns.Topic;

  /** CloudWatch Alarm for P99 latency exceeding threshold. */
  public readonly latencyAlarm: cloudwatch.Alarm;

  /** CloudWatch Alarm for error rate exceeding threshold. */
  public readonly errorRateAlarm: cloudwatch.Alarm;

  /** CloudWatch Alarm for retraining pipeline failure. */
  public readonly retrainingFailureAlarm: cloudwatch.Alarm;

  /** CloudWatch Alarm for Feature Store (DynamoDB) throttling. */
  public readonly featureStoreThrottlingAlarm: cloudwatch.Alarm;

  /** CloudWatch Dashboard with key metrics panels. */
  public readonly dashboard: cloudwatch.Dashboard;

  /** The custom metrics namespace used by the decision engine. */
  public readonly metricsNamespace: string;

  constructor(scope: Construct, id: string, props: ObservabilityProps) {
    super(scope, id);

    this.metricsNamespace = props.metricsNamespace;

    // --- SNS Topic for alarm notifications ---
    this.alarmTopic = new sns.Topic(this, 'AlarmNotificationTopic', {
      topicName: 'personalized-campaigns-alarms',
      displayName: 'Personalized Campaigns - Alarm Notifications',
    });

    // Subscribe email addresses to the alarm topic
    if (props.alarmNotificationEmails) {
      for (const email of props.alarmNotificationEmails) {
        this.alarmTopic.addSubscription(
          new sns_subscriptions.EmailSubscription(email),
        );
      }
    }

    // --- CloudWatch Alarm: P99 Latency > threshold (5 min evaluation) ---
    const latencyMetric = new cloudwatch.Metric({
      namespace: props.metricsNamespace,
      metricName: 'Latency',
      statistic: 'p99',
      period: cdk.Duration.minutes(1),
    });

    this.latencyAlarm = new cloudwatch.Alarm(this, 'P99LatencyAlarm', {
      alarmName: 'PersonalizedCampaigns-P99Latency',
      alarmDescription: `P99 latency exceeds ${props.latencyThresholdMs}ms over ${props.alarmEvaluationPeriods} evaluation periods`,
      metric: latencyMetric,
      threshold: props.latencyThresholdMs,
      evaluationPeriods: props.alarmEvaluationPeriods,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    this.latencyAlarm.addAlarmAction(new cloudwatch_actions.SnsAction(this.alarmTopic));
    this.latencyAlarm.addOkAction(new cloudwatch_actions.SnsAction(this.alarmTopic));

    // --- CloudWatch Alarm: Error Rate > threshold (5 min evaluation) ---
    const errorRateMetric = new cloudwatch.Metric({
      namespace: props.metricsNamespace,
      metricName: 'ErrorRate',
      statistic: 'Average',
      period: cdk.Duration.minutes(1),
    });

    this.errorRateAlarm = new cloudwatch.Alarm(this, 'ErrorRateAlarm', {
      alarmName: 'PersonalizedCampaigns-ErrorRate',
      alarmDescription: `Error rate exceeds ${props.errorRateThresholdPercent}% over ${props.alarmEvaluationPeriods} evaluation periods`,
      metric: errorRateMetric,
      threshold: props.errorRateThresholdPercent,
      evaluationPeriods: props.alarmEvaluationPeriods,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    this.errorRateAlarm.addAlarmAction(new cloudwatch_actions.SnsAction(this.alarmTopic));
    this.errorRateAlarm.addOkAction(new cloudwatch_actions.SnsAction(this.alarmTopic));

    // --- CloudWatch Alarm: Retraining failure ---
    const retrainingFailureMetric = new cloudwatch.Metric({
      namespace: props.metricsNamespace,
      metricName: 'RetrainingFailure',
      statistic: 'Sum',
      period: cdk.Duration.minutes(5),
    });

    this.retrainingFailureAlarm = new cloudwatch.Alarm(this, 'RetrainingFailureAlarm', {
      alarmName: 'PersonalizedCampaigns-RetrainingFailure',
      alarmDescription: 'Retraining pipeline has failed',
      metric: retrainingFailureMetric,
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    this.retrainingFailureAlarm.addAlarmAction(new cloudwatch_actions.SnsAction(this.alarmTopic));
    this.retrainingFailureAlarm.addOkAction(new cloudwatch_actions.SnsAction(this.alarmTopic));

    // --- CloudWatch Alarm: Feature Store (DynamoDB) throttling ---
    const throttlingMetric = new cloudwatch.Metric({
      namespace: 'AWS/DynamoDB',
      metricName: 'ThrottledRequests',
      statistic: 'Sum',
      period: cdk.Duration.minutes(1),
      dimensionsMap: {
        TableName: 'FeatureStore',
      },
    });

    this.featureStoreThrottlingAlarm = new cloudwatch.Alarm(this, 'FeatureStoreThrottlingAlarm', {
      alarmName: 'PersonalizedCampaigns-FeatureStoreThrottling',
      alarmDescription: 'Feature Store DynamoDB table is experiencing throttled requests',
      metric: throttlingMetric,
      threshold: 1,
      evaluationPeriods: props.alarmEvaluationPeriods,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    this.featureStoreThrottlingAlarm.addAlarmAction(new cloudwatch_actions.SnsAction(this.alarmTopic));
    this.featureStoreThrottlingAlarm.addOkAction(new cloudwatch_actions.SnsAction(this.alarmTopic));

    // --- CloudWatch Dashboard ---
    this.dashboard = new cloudwatch.Dashboard(this, 'OperationalDashboard', {
      dashboardName: 'PersonalizedCampaigns-DecisionEngine',
    });

    // Latency panel (p50, p95, p99)
    const latencyP50 = new cloudwatch.Metric({
      namespace: props.metricsNamespace,
      metricName: 'Latency',
      statistic: 'p50',
      period: cdk.Duration.minutes(1),
      label: 'P50 Latency',
    });

    const latencyP95 = new cloudwatch.Metric({
      namespace: props.metricsNamespace,
      metricName: 'Latency',
      statistic: 'p95',
      period: cdk.Duration.minutes(1),
      label: 'P95 Latency',
    });

    const latencyP99 = new cloudwatch.Metric({
      namespace: props.metricsNamespace,
      metricName: 'Latency',
      statistic: 'p99',
      period: cdk.Duration.minutes(1),
      label: 'P99 Latency',
    });

    // Throughput panel
    const throughputMetric = new cloudwatch.Metric({
      namespace: props.metricsNamespace,
      metricName: 'Throughput',
      statistic: 'Sum',
      period: cdk.Duration.minutes(1),
      label: 'Requests/min',
    });

    // Error rate panel
    const errorRateDashboardMetric = new cloudwatch.Metric({
      namespace: props.metricsNamespace,
      metricName: 'ErrorRate',
      statistic: 'Average',
      period: cdk.Duration.minutes(1),
      label: 'Error Rate (%)',
    });

    // Offers served panel
    const offersServedMetric = new cloudwatch.Metric({
      namespace: props.metricsNamespace,
      metricName: 'OffersServed',
      statistic: 'Sum',
      period: cdk.Duration.minutes(1),
      label: 'Offers Served',
    });

    const noOfferMetric = new cloudwatch.Metric({
      namespace: props.metricsNamespace,
      metricName: 'NoOfferAvailable',
      statistic: 'Sum',
      period: cdk.Duration.minutes(1),
      label: 'No Offer Available',
    });

    const frequencyLimitMetric = new cloudwatch.Metric({
      namespace: props.metricsNamespace,
      metricName: 'FrequencyLimitHit',
      statistic: 'Sum',
      period: cdk.Duration.minutes(1),
      label: 'Frequency Limit Hit',
    });

    // Add widgets to dashboard
    this.dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Decision Engine Latency (ms)',
        left: [latencyP50, latencyP95, latencyP99],
        width: 12,
        height: 6,
        leftAnnotations: [
          { value: props.latencyThresholdMs, label: 'P99 Threshold', color: '#ff0000' },
        ],
      }),
      new cloudwatch.GraphWidget({
        title: 'Throughput (requests/min)',
        left: [throughputMetric],
        width: 12,
        height: 6,
      }),
    );

    this.dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Error Rate (%)',
        left: [errorRateDashboardMetric],
        width: 12,
        height: 6,
        leftAnnotations: [
          { value: props.errorRateThresholdPercent, label: 'Error Threshold', color: '#ff0000' },
        ],
      }),
      new cloudwatch.GraphWidget({
        title: 'Offers Served / Rejections',
        left: [offersServedMetric, noOfferMetric, frequencyLimitMetric],
        width: 12,
        height: 6,
      }),
    );
  }
}
