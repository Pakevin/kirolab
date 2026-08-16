import {
  CloudWatchClient,
  PutMetricDataCommand,
  MetricDatum,
  StandardUnit,
} from '@aws-sdk/client-cloudwatch';
import { DecisionLog, DecisionMetrics } from '../../lib/types/observability';

/**
 * Supported metric names emitted by the decision engine.
 */
export type MetricName = keyof DecisionMetrics['metrics'];

/**
 * A single metric data point to emit.
 */
export interface MetricDataPoint {
  name: MetricName;
  value: number;
  unit: StandardUnit;
  dimensions?: Record<string, string>;
}

/**
 * Interface for the metrics emitter service (DI-friendly).
 */
export interface MetricsEmitter {
  emitMetric(dataPoint: MetricDataPoint): Promise<void>;
  emitMetrics(dataPoints: MetricDataPoint[]): Promise<void>;
  emitLatency(totalMs: number, dimensions?: Record<string, string>): Promise<void>;
  emitThroughput(count: number): Promise<void>;
  emitErrorRate(rate: number): Promise<void>;
  emitOfferServed(): Promise<void>;
  emitNoOfferAvailable(): Promise<void>;
  emitFrequencyLimitHit(): Promise<void>;
  emitScoreBelowThreshold(): Promise<void>;
}

/**
 * Interface for the structured decision logger (DI-friendly).
 */
export interface DecisionLogger {
  logDecision(log: DecisionLog): void;
}

/**
 * Interface for latency tracking across the decision engine pipeline.
 */
export interface LatencyTracker {
  startTimer(): LatencyTimer;
}

/**
 * Timer instance returned by LatencyTracker to measure elapsed time.
 */
export interface LatencyTimer {
  /** Mark the start of a named phase. */
  markStart(phase: LatencyPhase): void;
  /** Mark the end of a named phase and record its duration. */
  markEnd(phase: LatencyPhase): void;
  /** Get the elapsed time in ms for a completed phase. */
  getElapsed(phase: LatencyPhase): number;
  /** Get all recorded latencies. */
  getAll(): LatencyBreakdown;
}

/**
 * Named phases tracked during a recommendation decision.
 */
export type LatencyPhase = 'total' | 'featureStore' | 'scoring' | 'frequencyCheck';

/**
 * Latency breakdown for all tracked phases (in milliseconds).
 */
export interface LatencyBreakdown {
  totalLatencyMs: number;
  featureStoreLatencyMs: number;
  scoringLatencyMs: number;
  frequencyCheckLatencyMs: number;
}


// --- Implementations ---

const METRICS_NAMESPACE: DecisionMetrics['namespace'] = 'PersonalizedCampaigns/DecisionEngine';

/**
 * CloudWatch-backed metrics emitter for the decision engine.
 *
 * Publishes custom metrics to the PersonalizedCampaigns/DecisionEngine namespace.
 * Supports batching (up to 1000 metric data points per PutMetricData call, but
 * we keep individual calls simple since Lambda invocations are short-lived).
 *
 * Requirement 9.1: Emit latency, throughput, and error rate metrics.
 * Requirement 9.2: Emit business outcome counters (offers served, frequency hits, etc.).
 */
export class CloudWatchMetricsEmitter implements MetricsEmitter {
  private readonly client: CloudWatchClient;
  private readonly namespace: string;

  constructor(client?: CloudWatchClient, namespace?: string) {
    this.client = client ?? new CloudWatchClient({});
    this.namespace = namespace ?? METRICS_NAMESPACE;
  }

  /**
   * Emit a single metric data point to CloudWatch.
   */
  async emitMetric(dataPoint: MetricDataPoint): Promise<void> {
    await this.emitMetrics([dataPoint]);
  }

  /**
   * Emit multiple metric data points in a single PutMetricData call.
   * CloudWatch allows up to 1000 MetricDatum per call.
   */
  async emitMetrics(dataPoints: MetricDataPoint[]): Promise<void> {
    if (dataPoints.length === 0) return;

    const metricData: MetricDatum[] = dataPoints.map((dp) => {
      const datum: MetricDatum = {
        MetricName: dp.name,
        Value: dp.value,
        Unit: dp.unit,
        Timestamp: new Date(),
      };

      if (dp.dimensions && Object.keys(dp.dimensions).length > 0) {
        datum.Dimensions = Object.entries(dp.dimensions).map(([name, value]) => ({
          Name: name,
          Value: value,
        }));
      }

      return datum;
    });

    await this.client.send(
      new PutMetricDataCommand({
        Namespace: this.namespace,
        MetricData: metricData,
      }),
    );
  }

  /**
   * Emit total decision latency in milliseconds.
   */
  async emitLatency(totalMs: number, dimensions?: Record<string, string>): Promise<void> {
    await this.emitMetric({
      name: 'Latency',
      value: totalMs,
      unit: StandardUnit.Milliseconds,
      dimensions,
    });
  }

  /**
   * Emit throughput count (typically 1 per invocation).
   */
  async emitThroughput(count: number = 1): Promise<void> {
    await this.emitMetric({
      name: 'Throughput',
      value: count,
      unit: StandardUnit.Count,
    });
  }

  /**
   * Emit error rate percentage.
   */
  async emitErrorRate(rate: number): Promise<void> {
    await this.emitMetric({
      name: 'ErrorRate',
      value: rate,
      unit: StandardUnit.Percent,
    });
  }

  /**
   * Emit a counter increment for a successfully served offer.
   */
  async emitOfferServed(): Promise<void> {
    await this.emitMetric({
      name: 'OffersServed',
      value: 1,
      unit: StandardUnit.Count,
    });
  }

  /**
   * Emit a counter increment when no offer is available for a client.
   */
  async emitNoOfferAvailable(): Promise<void> {
    await this.emitMetric({
      name: 'NoOfferAvailable',
      value: 1,
      unit: StandardUnit.Count,
    });
  }

  /**
   * Emit a counter increment when a frequency limit prevents an offer.
   */
  async emitFrequencyLimitHit(): Promise<void> {
    await this.emitMetric({
      name: 'FrequencyLimitHit',
      value: 1,
      unit: StandardUnit.Count,
    });
  }

  /**
   * Emit a counter increment when score is below campaign threshold.
   */
  async emitScoreBelowThreshold(): Promise<void> {
    await this.emitMetric({
      name: 'ScoreBelowThreshold',
      value: 1,
      unit: StandardUnit.Count,
    });
  }
}

/**
 * Structured decision logger.
 *
 * Outputs JSON-formatted decision logs to stdout (picked up by CloudWatch Logs
 * when running inside Lambda). Each log entry contains all fields defined in
 * the DecisionLog interface for full observability of the decision pipeline.
 *
 * Requirement 9.5: Log every decision with clientId, campaigns evaluated, scores,
 * selected offer, and individual latencies.
 */
export class StructuredDecisionLogger implements DecisionLogger {
  private readonly logFn: (message: string) => void;

  constructor(logFn?: (message: string) => void) {
    this.logFn = logFn ?? console.log;
  }

  /**
   * Emit a structured JSON log entry for a decision.
   *
   * The output format is a single-line JSON object with all DecisionLog fields,
   * enriched with a `logType` discriminator for CloudWatch Logs Insights queries.
   */
  logDecision(log: DecisionLog): void {
    const structuredLog = {
      logType: 'DECISION',
      level: 'INFO',
      ...log,
    };

    this.logFn(JSON.stringify(structuredLog));
  }
}

/**
 * High-resolution latency tracker for decision engine phases.
 *
 * Uses `performance.now()` (or Date.now() fallback) for sub-millisecond
 * timing of individual pipeline phases: feature store lookup, ML scoring,
 * frequency check, and total end-to-end latency.
 *
 * Requirement 9.1: Track total latency.
 * Requirement 9.5: Track featureStoreLatencyMs, scoringLatencyMs, frequencyCheckLatencyMs.
 */
export class PerformanceLatencyTracker implements LatencyTracker {
  private readonly now: () => number;

  constructor(nowFn?: () => number) {
    this.now = nowFn ?? (() => Date.now());
  }

  /**
   * Start a new timer instance for tracking a single recommendation request.
   */
  startTimer(): LatencyTimer {
    return new DefaultLatencyTimer(this.now);
  }
}

/**
 * Internal timer implementation that tracks start/end marks per phase.
 */
class DefaultLatencyTimer implements LatencyTimer {
  private readonly now: () => number;
  private readonly starts: Map<LatencyPhase, number> = new Map();
  private readonly elapsed: Map<LatencyPhase, number> = new Map();

  constructor(nowFn: () => number) {
    this.now = nowFn;
  }

  markStart(phase: LatencyPhase): void {
    this.starts.set(phase, this.now());
  }

  markEnd(phase: LatencyPhase): void {
    const start = this.starts.get(phase);
    if (start !== undefined) {
      this.elapsed.set(phase, this.now() - start);
    }
  }

  getElapsed(phase: LatencyPhase): number {
    return this.elapsed.get(phase) ?? 0;
  }

  getAll(): LatencyBreakdown {
    return {
      totalLatencyMs: this.getElapsed('total'),
      featureStoreLatencyMs: this.getElapsed('featureStore'),
      scoringLatencyMs: this.getElapsed('scoring'),
      frequencyCheckLatencyMs: this.getElapsed('frequencyCheck'),
    };
  }
}
