/**
 * Interfaces for observability, logging, and metrics.
 */

/**
 * Structured decision log emitted by the decision engine.
 */
export interface DecisionLog {
  decisionId: string;
  timestamp: string;
  clientId: string;
  campaignsEvaluated: number;
  campaignsEligible: number;
  campaignsAfterFrequency: number;
  selectedCampaignId?: string;
  selectedScore?: number;
  totalLatencyMs: number;
  featureStoreLatencyMs: number;
  scoringLatencyMs: number;
  frequencyCheckLatencyMs: number;
  reason: string;
}

/**
 * Custom CloudWatch metrics structure for the decision engine.
 */
export interface DecisionMetrics {
  namespace: 'PersonalizedCampaigns/DecisionEngine';
  metrics: {
    Latency: number;               // ms - with dimensions p50, p95, p99
    Throughput: number;            // requests/s
    ErrorRate: number;             // percentage
    OffersServed: number;          // counter
    NoOfferAvailable: number;      // counter
    FrequencyLimitHit: number;     // counter
    ScoreBelowThreshold: number;   // counter
  };
}
