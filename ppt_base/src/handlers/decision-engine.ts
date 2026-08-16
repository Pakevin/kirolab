import {
  RecommendationRequest,
  RecommendationResponse,
  SelectedOffer,
  CampaignConfig,
  CampaignScore,
  ClientProfile,
  InteractionEvent,
} from '../../lib/types';
import { FeatureStoreClient } from '../services/feature-store-client';
import { ScoringService } from '../services/scoring-service';
import { FrequencyService } from '../services/frequency-service';
import { CampaignManager } from '../services/campaign-manager';
import { InteractionService } from '../services/interaction-service';
import {
  MetricsEmitter,
  DecisionLogger,
  LatencyTracker,
} from '../services/metrics-emitter';

/**
 * Minimal API Gateway event/result types to avoid external @types/aws-lambda dependency.
 */
export interface APIGatewayProxyEvent {
  body: string | null;
  headers: Record<string, string | undefined>;
  httpMethod: string;
  path: string;
  queryStringParameters?: Record<string, string | undefined> | null;
  pathParameters?: Record<string, string | undefined> | null;
  requestContext: Record<string, unknown>;
  resource: string;
  isBase64Encoded: boolean;
}

export interface APIGatewayProxyResult {
  statusCode: number;
  headers?: Record<string, string>;
  body: string;
}

/**
 * Interface for the Decision Engine as defined in the design document.
 *
 * Requirement 4.1: Select and return optimal offer within 300ms.
 * Requirement 4.2: Evaluate all active campaigns, select highest score passing frequency rules.
 * Requirement 4.3: Return empty response when no campaign is eligible.
 * Requirement 4.4: Support 1000+ concurrent recommendation requests.
 */
export interface DecisionEngine {
  recommend(request: RecommendationRequest): Promise<RecommendationResponse>;
  evaluateCampaigns(clientProfile: ClientProfile, campaigns: CampaignConfig[]): CampaignConfig[];
  applyFrequencyRules(clientId: string, eligibleCampaigns: CampaignScore[]): Promise<CampaignScore[]>;
  selectBestOffer(filteredScores: CampaignScore[], campaigns: CampaignConfig[]): SelectedOffer | null;
}

/**
 * Dependencies injected into the Decision Engine.
 */
export interface DecisionEngineDeps {
  featureStoreClient: FeatureStoreClient;
  scoringService: ScoringService;
  frequencyService: FrequencyService;
  campaignManager: CampaignManager;
  interactionService: InteractionService;
  metricsEmitter: MetricsEmitter;
  decisionLogger: DecisionLogger;
  latencyTracker: LatencyTracker;
}

/**
 * Implementation of the Decision Engine.
 *
 * Orchestrates the full recommendation flow:
 * 1. Fetch client profile from Feature Store
 * 2. Get active campaigns and evaluate eligibility
 * 3. Get propensity scores from SageMaker (with fallback)
 * 4. Apply frequency rules
 * 5. Select best offer (highest score, tie-break by priority)
 * 6. Record interaction and emit metrics
 * 7. Return response
 *
 * Requirement 4.1: Total latency < 300ms
 * Requirement 4.2: Highest score among eligible campaigns
 * Requirement 4.3: Empty response when no eligible campaigns
 */
export class DefaultDecisionEngine implements DecisionEngine {
  private readonly deps: DecisionEngineDeps;

  constructor(deps: DecisionEngineDeps) {
    this.deps = deps;
  }

  /**
   * Main recommendation flow.
   */
  async recommend(request: RecommendationRequest): Promise<RecommendationResponse> {
    const timer = this.deps.latencyTracker.startTimer();
    timer.markStart('total');

    const decisionId = this.generateDecisionId();

    try {
      // Step 1: Fetch client profile from Feature Store
      timer.markStart('featureStore');
      const clientProfile = await this.deps.featureStoreClient.getClientProfile(request.clientId);
      timer.markEnd('featureStore');

      // Step 2: Get active campaigns and evaluate eligibility
      const allCampaigns = await this.deps.campaignManager.getActiveCampaigns();
      const eligibleCampaigns = this.evaluateCampaigns(clientProfile, allCampaigns);

      if (eligibleCampaigns.length === 0) {
        timer.markEnd('total');
        const latencies = timer.getAll();

        await this.emitNoOfferMetrics(latencies.totalLatencyMs);
        this.logDecision(decisionId, request.clientId, allCampaigns.length, 0, 0, undefined, undefined, latencies, 'no_eligible_campaigns');

        return {
          clientId: request.clientId,
          decisionId,
          latencyMs: latencies.totalLatencyMs,
          reason: 'no_eligible_campaigns',
        };
      }

      // Step 3: Get propensity scores from SageMaker
      timer.markStart('scoring');
      const scoringResponse = await this.deps.scoringService.getScores({
        clientId: request.clientId,
        clientFeatures: clientProfile,
        campaigns: eligibleCampaigns,
      });
      timer.markEnd('scoring');

      // Step 4: Apply frequency rules
      timer.markStart('frequencyCheck');
      const filteredScores = await this.applyFrequencyRules(request.clientId, scoringResponse.scores);
      timer.markEnd('frequencyCheck');

      if (filteredScores.length === 0) {
        timer.markEnd('total');
        const latencies = timer.getAll();

        await this.deps.metricsEmitter.emitFrequencyLimitHit();
        await this.deps.metricsEmitter.emitLatency(latencies.totalLatencyMs);
        await this.deps.metricsEmitter.emitThroughput(1);
        this.logDecision(decisionId, request.clientId, allCampaigns.length, eligibleCampaigns.length, 0, undefined, undefined, latencies, 'frequency_limit_reached');

        return {
          clientId: request.clientId,
          decisionId,
          latencyMs: latencies.totalLatencyMs,
          reason: 'frequency_limit_reached',
        };
      }

      // Step 5: Select best offer (highest score, tie-break by priority)
      const selectedOffer = this.selectBestOffer(filteredScores, eligibleCampaigns);

      if (!selectedOffer) {
        timer.markEnd('total');
        const latencies = timer.getAll();

        await this.deps.metricsEmitter.emitScoreBelowThreshold();
        await this.deps.metricsEmitter.emitLatency(latencies.totalLatencyMs);
        await this.deps.metricsEmitter.emitThroughput(1);
        this.logDecision(decisionId, request.clientId, allCampaigns.length, eligibleCampaigns.length, filteredScores.length, undefined, undefined, latencies, 'score_below_threshold');

        return {
          clientId: request.clientId,
          decisionId,
          latencyMs: latencies.totalLatencyMs,
          reason: 'score_below_threshold',
        };
      }

      // Step 6: Increment frequency counter and record impression
      const selectedCampaign = eligibleCampaigns.find(c => c.campaignId === selectedOffer.campaignId);
      if (selectedCampaign) {
        await this.deps.frequencyService.incrementCounter(request.clientId, selectedCampaign.category);
      }

      const impressionEvent: InteractionEvent = {
        interactionId: this.generateInteractionId(),
        decisionId,
        clientId: request.clientId,
        campaignId: selectedOffer.campaignId,
        actionType: 'impression',
        timestamp: new Date().toISOString(),
        channel: request.channel,
      };
      await this.deps.interactionService.recordInteraction(impressionEvent);

      // Step 7: Emit metrics and log decision
      timer.markEnd('total');
      const latencies = timer.getAll();

      await this.deps.metricsEmitter.emitOfferServed();
      await this.deps.metricsEmitter.emitLatency(latencies.totalLatencyMs);
      await this.deps.metricsEmitter.emitThroughput(1);
      this.logDecision(decisionId, request.clientId, allCampaigns.length, eligibleCampaigns.length, filteredScores.length, selectedOffer.campaignId, selectedOffer.propensityScore, latencies, 'offer_selected');

      return {
        clientId: request.clientId,
        offer: selectedOffer,
        decisionId,
        latencyMs: latencies.totalLatencyMs,
        reason: 'offer_selected',
      };
    } catch (error) {
      timer.markEnd('total');
      const latencies = timer.getAll();

      await this.deps.metricsEmitter.emitErrorRate(1);
      await this.deps.metricsEmitter.emitLatency(latencies.totalLatencyMs);

      throw error;
    }
  }

  /**
   * Evaluate campaigns against a client profile.
   *
   * Filters active campaigns by:
   * 1. Status must be 'active'
   * 2. Current date must be within [startDate, endDate]
   * 3. Client must match segment criteria
   * 4. Client must pass all eligibility rules
   *
   * Note: getActiveCampaigns() already filters by status and date range,
   * but we add defensive checks here for testability and robustness.
   */
  evaluateCampaigns(clientProfile: ClientProfile, campaigns: CampaignConfig[]): CampaignConfig[] {
    const now = new Date().toISOString();

    return campaigns.filter((campaign) => {
      // Check status
      if (campaign.status !== 'active') {
        return false;
      }

      // Check date range
      if (campaign.startDate > now || campaign.endDate < now) {
        return false;
      }

      // Evaluate eligibility (segment criteria + rules)
      return this.deps.campaignManager.evaluateEligibility(clientProfile, campaign);
    });
  }

  /**
   * Apply frequency rules to filter out campaigns that exceed client limits.
   *
   * For each campaign score, checks the frequency limits for that campaign's
   * category. Returns only those scores whose category is still allowed.
   *
   * Uses fail-open strategy: if frequency check fails, the campaign is allowed
   * (as specified in the error handling strategy).
   */
  async applyFrequencyRules(clientId: string, campaignScores: CampaignScore[]): Promise<CampaignScore[]> {
    // We need the campaign configs to know categories
    // Map scores to their categories by looking up campaigns
    const allCampaigns = await this.deps.campaignManager.getActiveCampaigns();
    const campaignMap = new Map(allCampaigns.map(c => [c.campaignId, c]));

    const results: CampaignScore[] = [];

    for (const score of campaignScores) {
      const campaign = campaignMap.get(score.campaignId);
      if (!campaign) {
        continue;
      }

      try {
        const frequencyCheck = await this.deps.frequencyService.checkLimits(clientId, campaign.category);
        if (frequencyCheck.isAllowed) {
          results.push(score);
        }
      } catch {
        // Fail-open: if frequency check fails, allow the campaign
        results.push(score);
      }
    }

    return results;
  }

  /**
   * Select the best offer from filtered scores.
   *
   * Selection criteria (Property 3: Optimal campaign selection):
   * 1. Select campaign with highest propensity score
   * 2. If tie, select by highest priority
   * 3. Score must meet campaign's minScoreThreshold
   *
   * Returns null if no campaign meets the threshold.
   */
  selectBestOffer(filteredScores: CampaignScore[], campaigns: CampaignConfig[]): SelectedOffer | null {
    if (filteredScores.length === 0) {
      return null;
    }

    const campaignMap = new Map(campaigns.map(c => [c.campaignId, c]));

    // Filter out scores below the campaign's minimum threshold
    const aboveThreshold = filteredScores.filter((score) => {
      const campaign = campaignMap.get(score.campaignId);
      if (!campaign) return false;
      return score.propensityScore >= campaign.minScoreThreshold;
    });

    if (aboveThreshold.length === 0) {
      return null;
    }

    // Sort by score descending, then by priority descending for tie-breaking
    const sorted = [...aboveThreshold].sort((a, b) => {
      const scoreDiff = b.propensityScore - a.propensityScore;
      if (scoreDiff !== 0) return scoreDiff;

      // Tie-break by priority (higher priority wins)
      const campaignA = campaignMap.get(a.campaignId);
      const campaignB = campaignMap.get(b.campaignId);
      return (campaignB?.priority ?? 0) - (campaignA?.priority ?? 0);
    });

    const bestScore = sorted[0];
    const bestCampaign = campaignMap.get(bestScore.campaignId);

    if (!bestCampaign) {
      return null;
    }

    return {
      campaignId: bestCampaign.campaignId,
      campaignName: bestCampaign.name,
      offerContent: bestCampaign.offerContent,
      propensityScore: bestScore.propensityScore,
      priority: bestCampaign.priority,
    };
  }

  // --- Private helpers ---

  private async emitNoOfferMetrics(totalLatencyMs: number): Promise<void> {
    await this.deps.metricsEmitter.emitNoOfferAvailable();
    await this.deps.metricsEmitter.emitLatency(totalLatencyMs);
    await this.deps.metricsEmitter.emitThroughput(1);
  }

  private logDecision(
    decisionId: string,
    clientId: string,
    campaignsEvaluated: number,
    campaignsEligible: number,
    campaignsAfterFrequency: number,
    selectedCampaignId: string | undefined,
    selectedScore: number | undefined,
    latencies: { totalLatencyMs: number; featureStoreLatencyMs: number; scoringLatencyMs: number; frequencyCheckLatencyMs: number },
    reason: string,
  ): void {
    this.deps.decisionLogger.logDecision({
      decisionId,
      timestamp: new Date().toISOString(),
      clientId,
      campaignsEvaluated,
      campaignsEligible,
      campaignsAfterFrequency,
      selectedCampaignId,
      selectedScore,
      totalLatencyMs: latencies.totalLatencyMs,
      featureStoreLatencyMs: latencies.featureStoreLatencyMs,
      scoringLatencyMs: latencies.scoringLatencyMs,
      frequencyCheckLatencyMs: latencies.frequencyCheckLatencyMs,
      reason,
    });
  }

  private generateDecisionId(): string {
    const timestamp = Date.now().toString(36);
    const random = Math.random().toString(36).substring(2, 10);
    return `dec_${timestamp}_${random}`;
  }

  private generateInteractionId(): string {
    const timestamp = Date.now().toString(36);
    const random = Math.random().toString(36).substring(2, 10);
    return `int_${timestamp}_${random}`;
  }
}

/**
 * Lambda handler for the Decision Engine.
 *
 * Parses the incoming API Gateway event, delegates to the DecisionEngine,
 * and returns a properly formatted API Gateway response.
 */
export function createHandler(engine: DecisionEngine) {
  return async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
    try {
      if (!event.body) {
        return {
          statusCode: 400,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ error: 'Request body is required' }),
        };
      }

      const request: RecommendationRequest = JSON.parse(event.body);

      // Validate required fields
      if (!request.clientId || !request.channel) {
        return {
          statusCode: 400,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ error: 'clientId and channel are required' }),
        };
      }

      if (request.channel !== 'mobile_app' && request.channel !== 'web') {
        return {
          statusCode: 400,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ error: 'channel must be "mobile_app" or "web"' }),
        };
      }

      const response = await engine.recommend(request);

      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(response),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Internal server error';
      return {
        statusCode: 500,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ error: message }),
      };
    }
  };
}
