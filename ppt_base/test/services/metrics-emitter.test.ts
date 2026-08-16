import { StandardUnit } from '@aws-sdk/client-cloudwatch';
import {
  CloudWatchMetricsEmitter,
  StructuredDecisionLogger,
  PerformanceLatencyTracker,
  MetricDataPoint,
} from '../../src/services/metrics-emitter';
import { DecisionLog } from '../../lib/types/observability';

// Mock CloudWatch client
const mockSend = jest.fn().mockResolvedValue({});
const mockCloudWatchClient = { send: mockSend } as any;

describe('CloudWatchMetricsEmitter', () => {
  let emitter: CloudWatchMetricsEmitter;

  beforeEach(() => {
    jest.clearAllMocks();
    emitter = new CloudWatchMetricsEmitter(mockCloudWatchClient);
  });

  it('should emit a single metric with correct namespace', async () => {
    await emitter.emitMetric({
      name: 'Latency',
      value: 150,
      unit: StandardUnit.Milliseconds,
    });

    expect(mockSend).toHaveBeenCalledTimes(1);
    const command = mockSend.mock.calls[0][0];
    expect(command.input.Namespace).toBe('PersonalizedCampaigns/DecisionEngine');
    expect(command.input.MetricData).toHaveLength(1);
    expect(command.input.MetricData[0].MetricName).toBe('Latency');
    expect(command.input.MetricData[0].Value).toBe(150);
    expect(command.input.MetricData[0].Unit).toBe(StandardUnit.Milliseconds);
  });

  it('should emit multiple metrics in a single call', async () => {
    const dataPoints: MetricDataPoint[] = [
      { name: 'Latency', value: 200, unit: StandardUnit.Milliseconds },
      { name: 'Throughput', value: 1, unit: StandardUnit.Count },
    ];

    await emitter.emitMetrics(dataPoints);

    expect(mockSend).toHaveBeenCalledTimes(1);
    const command = mockSend.mock.calls[0][0];
    expect(command.input.MetricData).toHaveLength(2);
  });

  it('should not call CloudWatch when no data points are provided', async () => {
    await emitter.emitMetrics([]);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('should include dimensions when provided', async () => {
    await emitter.emitMetric({
      name: 'Latency',
      value: 100,
      unit: StandardUnit.Milliseconds,
      dimensions: { Channel: 'mobile_app' },
    });

    const command = mockSend.mock.calls[0][0];
    expect(command.input.MetricData[0].Dimensions).toEqual([
      { Name: 'Channel', Value: 'mobile_app' },
    ]);
  });

  it('should emit latency metric correctly', async () => {
    await emitter.emitLatency(250);

    const command = mockSend.mock.calls[0][0];
    expect(command.input.MetricData[0].MetricName).toBe('Latency');
    expect(command.input.MetricData[0].Value).toBe(250);
    expect(command.input.MetricData[0].Unit).toBe(StandardUnit.Milliseconds);
  });

  it('should emit throughput metric correctly', async () => {
    await emitter.emitThroughput(1);

    const command = mockSend.mock.calls[0][0];
    expect(command.input.MetricData[0].MetricName).toBe('Throughput');
    expect(command.input.MetricData[0].Value).toBe(1);
    expect(command.input.MetricData[0].Unit).toBe(StandardUnit.Count);
  });

  it('should emit error rate metric correctly', async () => {
    await emitter.emitErrorRate(0.5);

    const command = mockSend.mock.calls[0][0];
    expect(command.input.MetricData[0].MetricName).toBe('ErrorRate');
    expect(command.input.MetricData[0].Value).toBe(0.5);
    expect(command.input.MetricData[0].Unit).toBe(StandardUnit.Percent);
  });

  it('should emit OffersServed counter', async () => {
    await emitter.emitOfferServed();

    const command = mockSend.mock.calls[0][0];
    expect(command.input.MetricData[0].MetricName).toBe('OffersServed');
    expect(command.input.MetricData[0].Value).toBe(1);
  });

  it('should emit NoOfferAvailable counter', async () => {
    await emitter.emitNoOfferAvailable();

    const command = mockSend.mock.calls[0][0];
    expect(command.input.MetricData[0].MetricName).toBe('NoOfferAvailable');
    expect(command.input.MetricData[0].Value).toBe(1);
  });

  it('should emit FrequencyLimitHit counter', async () => {
    await emitter.emitFrequencyLimitHit();

    const command = mockSend.mock.calls[0][0];
    expect(command.input.MetricData[0].MetricName).toBe('FrequencyLimitHit');
    expect(command.input.MetricData[0].Value).toBe(1);
  });

  it('should emit ScoreBelowThreshold counter', async () => {
    await emitter.emitScoreBelowThreshold();

    const command = mockSend.mock.calls[0][0];
    expect(command.input.MetricData[0].MetricName).toBe('ScoreBelowThreshold');
    expect(command.input.MetricData[0].Value).toBe(1);
  });

  it('should use custom namespace when provided', async () => {
    const customEmitter = new CloudWatchMetricsEmitter(mockCloudWatchClient, 'Custom/Namespace');
    await customEmitter.emitOfferServed();

    const command = mockSend.mock.calls[0][0];
    expect(command.input.Namespace).toBe('Custom/Namespace');
  });
});

describe('StructuredDecisionLogger', () => {
  it('should output a JSON log with all DecisionLog fields', () => {
    const logOutput: string[] = [];
    const logger = new StructuredDecisionLogger((msg) => logOutput.push(msg));

    const decisionLog: DecisionLog = {
      decisionId: 'dec-001',
      timestamp: '2024-01-15T10:30:00Z',
      clientId: 'client-123',
      campaignsEvaluated: 10,
      campaignsEligible: 5,
      campaignsAfterFrequency: 3,
      selectedCampaignId: 'camp-001',
      selectedScore: 0.87,
      totalLatencyMs: 180,
      featureStoreLatencyMs: 25,
      scoringLatencyMs: 120,
      frequencyCheckLatencyMs: 15,
      reason: 'offer_selected',
    };

    logger.logDecision(decisionLog);

    expect(logOutput).toHaveLength(1);
    const parsed = JSON.parse(logOutput[0]);

    expect(parsed.logType).toBe('DECISION');
    expect(parsed.level).toBe('INFO');
    expect(parsed.decisionId).toBe('dec-001');
    expect(parsed.clientId).toBe('client-123');
    expect(parsed.campaignsEvaluated).toBe(10);
    expect(parsed.campaignsEligible).toBe(5);
    expect(parsed.campaignsAfterFrequency).toBe(3);
    expect(parsed.selectedCampaignId).toBe('camp-001');
    expect(parsed.selectedScore).toBe(0.87);
    expect(parsed.totalLatencyMs).toBe(180);
    expect(parsed.featureStoreLatencyMs).toBe(25);
    expect(parsed.scoringLatencyMs).toBe(120);
    expect(parsed.frequencyCheckLatencyMs).toBe(15);
    expect(parsed.reason).toBe('offer_selected');
  });

  it('should handle decision log without selected campaign', () => {
    const logOutput: string[] = [];
    const logger = new StructuredDecisionLogger((msg) => logOutput.push(msg));

    const decisionLog: DecisionLog = {
      decisionId: 'dec-002',
      timestamp: '2024-01-15T10:31:00Z',
      clientId: 'client-456',
      campaignsEvaluated: 8,
      campaignsEligible: 0,
      campaignsAfterFrequency: 0,
      totalLatencyMs: 90,
      featureStoreLatencyMs: 30,
      scoringLatencyMs: 45,
      frequencyCheckLatencyMs: 10,
      reason: 'no_eligible_campaigns',
    };

    logger.logDecision(decisionLog);

    const parsed = JSON.parse(logOutput[0]);
    expect(parsed.selectedCampaignId).toBeUndefined();
    expect(parsed.selectedScore).toBeUndefined();
    expect(parsed.reason).toBe('no_eligible_campaigns');
  });
});

describe('PerformanceLatencyTracker', () => {
  it('should track latency for individual phases', () => {
    let time = 0;
    const tracker = new PerformanceLatencyTracker(() => time);
    const timer = tracker.startTimer();

    // Total phase
    timer.markStart('total');
    time = 10;
    timer.markStart('featureStore');
    time = 35;
    timer.markEnd('featureStore');

    time = 40;
    timer.markStart('scoring');
    time = 160;
    timer.markEnd('scoring');

    time = 165;
    timer.markStart('frequencyCheck');
    time = 180;
    timer.markEnd('frequencyCheck');

    time = 185;
    timer.markEnd('total');

    expect(timer.getElapsed('total')).toBe(185);
    expect(timer.getElapsed('featureStore')).toBe(25);
    expect(timer.getElapsed('scoring')).toBe(120);
    expect(timer.getElapsed('frequencyCheck')).toBe(15);
  });

  it('should return all latencies via getAll()', () => {
    let time = 0;
    const tracker = new PerformanceLatencyTracker(() => time);
    const timer = tracker.startTimer();

    timer.markStart('total');
    time = 5;
    timer.markStart('featureStore');
    time = 20;
    timer.markEnd('featureStore');
    time = 25;
    timer.markStart('scoring');
    time = 100;
    timer.markEnd('scoring');
    time = 105;
    timer.markStart('frequencyCheck');
    time = 115;
    timer.markEnd('frequencyCheck');
    time = 120;
    timer.markEnd('total');

    const breakdown = timer.getAll();
    expect(breakdown).toEqual({
      totalLatencyMs: 120,
      featureStoreLatencyMs: 15,
      scoringLatencyMs: 75,
      frequencyCheckLatencyMs: 10,
    });
  });

  it('should return 0 for phases that were never marked', () => {
    const tracker = new PerformanceLatencyTracker(() => 0);
    const timer = tracker.startTimer();

    expect(timer.getElapsed('total')).toBe(0);
    expect(timer.getElapsed('featureStore')).toBe(0);
    expect(timer.getElapsed('scoring')).toBe(0);
    expect(timer.getElapsed('frequencyCheck')).toBe(0);
  });

  it('should return 0 for phases that were started but never ended', () => {
    let time = 0;
    const tracker = new PerformanceLatencyTracker(() => time);
    const timer = tracker.startTimer();

    timer.markStart('scoring');
    time = 50;
    // Never call markEnd

    expect(timer.getElapsed('scoring')).toBe(0);
  });
});
