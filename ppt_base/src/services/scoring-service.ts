import {
  SageMakerRuntimeClient,
  InvokeEndpointCommand,
} from '@aws-sdk/client-sagemaker-runtime';
import {
  SageMakerClient,
  DescribeEndpointCommand,
} from '@aws-sdk/client-sagemaker';
import {
  ScoringRequest,
  ScoringResponse,
  CampaignScore,
} from '../../lib/types';

/**
 * Health status of the SageMaker scoring endpoint.
 */
export interface ModelHealthStatus {
  endpointName: string;
  status: string;
  instanceCount: number;
  lastModified?: Date;
  isHealthy: boolean;
}

/**
 * Interface for the Scoring Service as defined in the design document.
 */
export interface ScoringService {
  getScores(request: ScoringRequest): Promise<ScoringResponse>;
  getModelHealth(): Promise<ModelHealthStatus>;
}

/**
 * Circuit breaker states.
 */
enum CircuitState {
  CLOSED = 'CLOSED',
  OPEN = 'OPEN',
  HALF_OPEN = 'HALF_OPEN',
}

/**
 * Configuration for the circuit breaker pattern.
 */
export interface CircuitBreakerConfig {
  /** Number of failures before opening the circuit. Default: 5 */
  failureThreshold: number;
  /** Time window in ms to track failures. Default: 30000 (30s) */
  failureWindowMs: number;
  /** Time in ms before transitioning from OPEN to HALF_OPEN. Default: 60000 (60s) */
  recoveryTimeoutMs: number;
}

const DEFAULT_CIRCUIT_BREAKER_CONFIG: CircuitBreakerConfig = {
  failureThreshold: 5,
  failureWindowMs: 30_000,
  recoveryTimeoutMs: 60_000,
};

/**
 * SageMaker-backed Scoring Service with circuit breaker pattern.
 *
 * Invokes a SageMaker endpoint to get propensity scores for client-campaign
 * pairs. Implements a circuit breaker that opens after repeated failures and
 * falls back to priority-based scoring when the circuit is open.
 *
 * Designed for use inside Lambda handlers in the decision engine.
 *
 * Requirement 3.1: Calculate propensity score for each client-campaign pair.
 * Requirement 3.2: Scores within [0.0, 1.0].
 * Requirement 3.4: Automatic retraining / health tracking.
 */
export class SageMakerScoringService implements ScoringService {
  private readonly runtimeClient: SageMakerRuntimeClient;
  private readonly sagemakerClient: SageMakerClient;
  private readonly endpointName: string;
  private readonly circuitBreakerConfig: CircuitBreakerConfig;

  // Circuit breaker state
  private circuitState: CircuitState = CircuitState.CLOSED;
  private failureTimestamps: number[] = [];
  private lastFailureTime: number = 0;

  constructor(
    endpointName: string,
    runtimeClient?: SageMakerRuntimeClient,
    sagemakerClient?: SageMakerClient,
    circuitBreakerConfig?: Partial<CircuitBreakerConfig>,
  ) {
    this.endpointName = endpointName;
    this.runtimeClient = runtimeClient ?? new SageMakerRuntimeClient({});
    this.sagemakerClient = sagemakerClient ?? new SageMakerClient({});
    this.circuitBreakerConfig = {
      ...DEFAULT_CIRCUIT_BREAKER_CONFIG,
      ...circuitBreakerConfig,
    };
  }

  /**
   * Get propensity scores for the given client and campaigns.
   *
   * If the circuit is CLOSED or HALF_OPEN, invokes SageMaker endpoint.
   * If the circuit is OPEN, returns priority-based fallback scores.
   *
   * Requirement 3.1: Calculate propensity score for each client-campaign pair.
   * Requirement 3.2: All scores are in [0.0, 1.0].
   */
  async getScores(request: ScoringRequest): Promise<ScoringResponse> {
    const startTime = Date.now();

    // Check circuit state
    if (this.circuitState === CircuitState.OPEN) {
      if (this.shouldAttemptRecovery()) {
        this.circuitState = CircuitState.HALF_OPEN;
      } else {
        // Fallback to priority-based scoring
        return this.buildFallbackResponse(request, startTime);
      }
    }

    try {
      const response = await this.invokeSageMaker(request);
      this.onSuccess();
      return {
        ...response,
        inferenceLatencyMs: Date.now() - startTime,
      };
    } catch (error) {
      this.onFailure();

      // If circuit just opened or was half-open, return fallback
      if (
        this.circuitState === CircuitState.OPEN ||
        this.circuitState === CircuitState.HALF_OPEN
      ) {
        this.circuitState = CircuitState.OPEN;
        return this.buildFallbackResponse(request, startTime);
      }

      // Circuit still closed but had a failure — rethrow
      throw error;
    }
  }

  /**
   * Check SageMaker endpoint health by calling DescribeEndpoint.
   *
   * Requirement 3.4: Monitor model health for automatic updates.
   */
  async getModelHealth(): Promise<ModelHealthStatus> {
    try {
      const response = await this.sagemakerClient.send(
        new DescribeEndpointCommand({
          EndpointName: this.endpointName,
        }),
      );

      const isHealthy = response.EndpointStatus === 'InService';

      return {
        endpointName: this.endpointName,
        status: response.EndpointStatus ?? 'Unknown',
        instanceCount: response.ProductionVariants?.[0]?.CurrentInstanceCount ?? 0,
        lastModified: response.LastModifiedTime,
        isHealthy,
      };
    } catch (error) {
      return {
        endpointName: this.endpointName,
        status: 'Error',
        instanceCount: 0,
        isHealthy: false,
      };
    }
  }

  // -------------------------------------------------------------------
  // Circuit Breaker internals
  // -------------------------------------------------------------------

  /**
   * Get the current circuit state (exposed for testing).
   */
  getCircuitState(): CircuitState {
    return this.circuitState;
  }

  /**
   * Record a successful call — reset the circuit if it was half-open.
   */
  private onSuccess(): void {
    if (this.circuitState === CircuitState.HALF_OPEN) {
      this.circuitState = CircuitState.CLOSED;
    }
    this.failureTimestamps = [];
  }

  /**
   * Record a failure and potentially open the circuit.
   */
  private onFailure(): void {
    const now = Date.now();
    this.lastFailureTime = now;

    // Remove failures outside the window
    const windowStart = now - this.circuitBreakerConfig.failureWindowMs;
    this.failureTimestamps = this.failureTimestamps.filter((ts) => ts >= windowStart);
    this.failureTimestamps.push(now);

    if (this.failureTimestamps.length >= this.circuitBreakerConfig.failureThreshold) {
      this.circuitState = CircuitState.OPEN;
    }
  }

  /**
   * Determine if enough time has passed to attempt recovery (half-open).
   */
  private shouldAttemptRecovery(): boolean {
    const elapsed = Date.now() - this.lastFailureTime;
    return elapsed >= this.circuitBreakerConfig.recoveryTimeoutMs;
  }

  // -------------------------------------------------------------------
  // SageMaker invocation
  // -------------------------------------------------------------------

  /**
   * Invoke the SageMaker endpoint with the scoring request payload.
   */
  private async invokeSageMaker(request: ScoringRequest): Promise<ScoringResponse> {
    const payload = JSON.stringify({
      clientId: request.clientId,
      features: request.clientFeatures,
      campaigns: request.campaigns.map((c) => ({
        campaignId: c.campaignId,
        category: c.category,
        priority: c.priority,
      })),
    });

    const response = await this.runtimeClient.send(
      new InvokeEndpointCommand({
        EndpointName: this.endpointName,
        ContentType: 'application/json',
        Accept: 'application/json',
        Body: new TextEncoder().encode(payload),
      }),
    );

    const responseBody = new TextDecoder().decode(response.Body);
    const parsed = JSON.parse(responseBody);

    // Extract scores and ensure they are within [0.0, 1.0]
    const scores: CampaignScore[] = (parsed.scores ?? []).map(
      (s: { campaignId: string; propensityScore: number; confidence: number }) => ({
        campaignId: s.campaignId,
        propensityScore: Math.max(0, Math.min(1, s.propensityScore)),
        confidence: Math.max(0, Math.min(1, s.confidence)),
      }),
    );

    return {
      clientId: request.clientId,
      scores,
      modelVersion: parsed.modelVersion ?? 'unknown',
      inferenceLatencyMs: 0, // will be overwritten by caller
    };
  }

  // -------------------------------------------------------------------
  // Fallback logic
  // -------------------------------------------------------------------

  /**
   * Build a fallback response using campaign priority to generate scores.
   *
   * Priority is in range [1, 100]. We normalize to [0.0, 1.0] by dividing by 100.
   * This ensures higher-priority campaigns get higher scores when the model
   * is unavailable.
   */
  private buildFallbackResponse(
    request: ScoringRequest,
    startTime: number,
  ): ScoringResponse {
    const scores: CampaignScore[] = request.campaigns.map((campaign) => ({
      campaignId: campaign.campaignId,
      propensityScore: campaign.priority / 100,
      confidence: 0, // no ML confidence in fallback mode
    }));

    return {
      clientId: request.clientId,
      scores,
      modelVersion: 'fallback-priority',
      inferenceLatencyMs: Date.now() - startTime,
    };
  }
}
