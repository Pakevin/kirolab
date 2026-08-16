import {
  DefaultDecisionEngine,
  DecisionEngineDeps,
  createHandler,
  APIGatewayProxyEvent,
} from '../../src/handlers/decision-engine';
import {
  RecommendationRequest,
  CampaignConfig,
  CampaignScore,
  ClientProfile,
  ScoringResponse,
} from '../../lib/types';
import { FrequencyCheckResult } from '../../lib/types/frequency';
import { FeatureStoreClient } from '../../src/services/feature-store-client';
import { ScoringService, ModelHealthStatus } from '../../src/services/scoring-service';
import { FrequencyService } from '../../src/services/frequency-service';
import { CampaignManager, CreateCampaignInput, UpdateCampaignInput } from '../../src/services/campaign-manager';
import { InteractionService } from '../../src/services/interaction-service';
import {
  MetricsEmitter,
  DecisionLogger,
  LatencyTracker,
  LatencyTimer,
  MetricDataPoint,
  LatencyBreakdown,
} from '../../src/services/metrics-emitter';
import { DecisionLog } from '../../lib/types/observability';
import { InteractionEvent } from '../../lib/types/events';

// --- Test Fixtures ---

function createMockClientProfile(clientId: string = 'client-001'): ClientProfile {
  return {
    clientId,
    demographics: { age: 35, region: 'madrid' },
    products: { activeProducts: ['savings', 'credit_card'] },
    behavior: { loginFrequency: 5, lastPurchaseDays: 10 },
    session: { currentPage: '/dashboard', sessionDuration: 120 },
  };
}

function createMockCampaign(overrides: Partial<CampaignConfig> = {}): CampaignConfig {
  const now = new Date();
  const startDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const endDate = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();

  return {
    campaignId: 'camp-001',
    name: 'Test Campaign',
    status: 'active',
    category: 'credit',
    segmentCriteria: { ageRange: { min: 18, max: 65 } },
    eligibilityRules: [],
    priority: 50,
    startDate,
    endDate,
    offerContent: {
      title: 'Great Offer',
      description: 'A great deal for you',
      ctaText: 'Apply Now',
      ctaUrl: '/apply',
    },
    minScoreThreshold: 0.3,
    createdAt: startDate,
    updatedAt: startDate,
    ...overrides,
  };
}

// --- Mock Implementations ---

function createMockFeatureStoreClient(profile?: ClientProfile): FeatureStoreClient {
  return {
    getClientProfile: jest.fn().mockResolvedValue(profile ?? createMockClientProfile()),
    updateFeatures: jest.fn().mockResolvedValue(undefined),
    batchGetProfiles: jest.fn().mockResolvedValue([]),
  };
}

function createMockScoringService(scores?: CampaignScore[]): ScoringService {
  const response: ScoringResponse = {
    clientId: 'client-001',
    scores: scores ?? [{ campaignId: 'camp-001', propensityScore: 0.85, confidence: 0.9 }],
    modelVersion: 'v1.0',
    inferenceLatencyMs: 25,
  };
  return {
    getScores: jest.fn().mockResolvedValue(response),
    getModelHealth: jest.fn().mockResolvedValue({ endpointName: 'test', status: 'InService', instanceCount: 2, isHealthy: true } as ModelHealthStatus),
  };
}

function createMockFrequencyService(isAllowed: boolean = true): FrequencyService {
  const checkResult: FrequencyCheckResult = {
    isAllowed,
    remainingDaily: isAllowed ? 3 : 0,
    remainingWeekly: isAllowed ? 10 : 0,
    remainingMonthly: isAllowed ? 30 : 0,
    ...(isAllowed ? {} : { reason: 'daily_limit' as const }),
  };
  return {
    checkLimits: jest.fn().mockResolvedValue(checkResult),
    incrementCounter: jest.fn().mockResolvedValue(undefined),
    getRules: jest.fn().mockResolvedValue([]),
    updateRule: jest.fn().mockResolvedValue(undefined),
  };
}

function createMockCampaignManager(campaigns?: CampaignConfig[]): CampaignManager {
  const activeCampaigns = campaigns ?? [createMockCampaign()];
  return {
    getActiveCampaigns: jest.fn().mockResolvedValue(activeCampaigns),
    evaluateEligibility: jest.fn().mockReturnValue(true),
    createCampaign: jest.fn().mockResolvedValue(activeCampaigns[0]),
    getCampaign: jest.fn().mockResolvedValue(activeCampaigns[0]),
    updateCampaign: jest.fn().mockResolvedValue(activeCampaigns[0]),
    activateCampaign: jest.fn().mockResolvedValue(activeCampaigns[0]),
    pauseCampaign: jest.fn().mockResolvedValue(activeCampaigns[0]),
    completeCampaign: jest.fn().mockResolvedValue(activeCampaigns[0]),
  };
}

function createMockInteractionService(): InteractionService {
  return {
    recordInteraction: jest.fn().mockResolvedValue(undefined),
    getCampaignMetrics: jest.fn().mockResolvedValue({ campaignId: '', impressions: 0, clicks: 0, conversions: 0, conversionRate: 0 }),
  };
}

function createMockMetricsEmitter(): MetricsEmitter {
  return {
    emitMetric: jest.fn().mockResolvedValue(undefined),
    emitMetrics: jest.fn().mockResolvedValue(undefined),
    emitLatency: jest.fn().mockResolvedValue(undefined),
    emitThroughput: jest.fn().mockResolvedValue(undefined),
    emitErrorRate: jest.fn().mockResolvedValue(undefined),
    emitOfferServed: jest.fn().mockResolvedValue(undefined),
    emitNoOfferAvailable: jest.fn().mockResolvedValue(undefined),
    emitFrequencyLimitHit: jest.fn().mockResolvedValue(undefined),
    emitScoreBelowThreshold: jest.fn().mockResolvedValue(undefined),
  };
}

function createMockDecisionLogger(): DecisionLogger {
  return {
    logDecision: jest.fn(),
  };
}

function createMockLatencyTracker(): LatencyTracker {
  const breakdown: LatencyBreakdown = {
    totalLatencyMs: 50,
    featureStoreLatencyMs: 10,
    scoringLatencyMs: 25,
    frequencyCheckLatencyMs: 5,
  };

  const timer: LatencyTimer = {
    markStart: jest.fn(),
    markEnd: jest.fn(),
    getElapsed: jest.fn().mockReturnValue(50),
    getAll: jest.fn().mockReturnValue(breakdown),
  };

  return {
    startTimer: jest.fn().mockReturnValue(timer),
  };
}

function createDeps(overrides: Partial<DecisionEngineDeps> = {}): DecisionEngineDeps {
  return {
    featureStoreClient: createMockFeatureStoreClient(),
    scoringService: createMockScoringService(),
    frequencyService: createMockFrequencyService(),
    campaignManager: createMockCampaignManager(),
    interactionService: createMockInteractionService(),
    metricsEmitter: createMockMetricsEmitter(),
    decisionLogger: createMockDecisionLogger(),
    latencyTracker: createMockLatencyTracker(),
    ...overrides,
  };
}

// --- Tests ---

describe('DefaultDecisionEngine', () => {
  describe('recommend()', () => {
    it('should return a selected offer when a campaign is eligible and scores above threshold', async () => {
      const deps = createDeps();
      const engine = new DefaultDecisionEngine(deps);

      const request: RecommendationRequest = {
        clientId: 'client-001',
        channel: 'mobile_app',
      };

      const response = await engine.recommend(request);

      expect(response.clientId).toBe('client-001');
      expect(response.reason).toBe('offer_selected');
      expect(response.offer).toBeDefined();
      expect(response.offer!.campaignId).toBe('camp-001');
      expect(response.offer!.propensityScore).toBe(0.85);
      expect(response.decisionId).toMatch(/^dec_/);
      expect(response.latencyMs).toBeGreaterThanOrEqual(0);
    });

    it('should return no_eligible_campaigns when no campaigns pass eligibility', async () => {
      const campaignManager = createMockCampaignManager();
      (campaignManager.evaluateEligibility as jest.Mock).mockReturnValue(false);

      const deps = createDeps({ campaignManager });
      const engine = new DefaultDecisionEngine(deps);

      const request: RecommendationRequest = {
        clientId: 'client-001',
        channel: 'web',
      };

      const response = await engine.recommend(request);

      expect(response.reason).toBe('no_eligible_campaigns');
      expect(response.offer).toBeUndefined();
    });

    it('should return no_eligible_campaigns when no active campaigns exist', async () => {
      const campaignManager = createMockCampaignManager([]);

      const deps = createDeps({ campaignManager });
      const engine = new DefaultDecisionEngine(deps);

      const request: RecommendationRequest = {
        clientId: 'client-001',
        channel: 'mobile_app',
      };

      const response = await engine.recommend(request);

      expect(response.reason).toBe('no_eligible_campaigns');
      expect(response.offer).toBeUndefined();
    });

    it('should return frequency_limit_reached when all campaigns are blocked by frequency', async () => {
      const frequencyService = createMockFrequencyService(false);

      const deps = createDeps({ frequencyService });
      const engine = new DefaultDecisionEngine(deps);

      const request: RecommendationRequest = {
        clientId: 'client-001',
        channel: 'mobile_app',
      };

      const response = await engine.recommend(request);

      expect(response.reason).toBe('frequency_limit_reached');
      expect(response.offer).toBeUndefined();
      expect(deps.metricsEmitter.emitFrequencyLimitHit).toHaveBeenCalled();
    });

    it('should return score_below_threshold when all scores are below campaign threshold', async () => {
      const campaign = createMockCampaign({ minScoreThreshold: 0.9 });
      const campaignManager = createMockCampaignManager([campaign]);
      const scoringService = createMockScoringService([
        { campaignId: 'camp-001', propensityScore: 0.5, confidence: 0.8 },
      ]);

      const deps = createDeps({ campaignManager, scoringService });
      const engine = new DefaultDecisionEngine(deps);

      const request: RecommendationRequest = {
        clientId: 'client-001',
        channel: 'mobile_app',
      };

      const response = await engine.recommend(request);

      expect(response.reason).toBe('score_below_threshold');
      expect(response.offer).toBeUndefined();
      expect(deps.metricsEmitter.emitScoreBelowThreshold).toHaveBeenCalled();
    });

    it('should increment frequency counter and record impression when offer is selected', async () => {
      const deps = createDeps();
      const engine = new DefaultDecisionEngine(deps);

      const request: RecommendationRequest = {
        clientId: 'client-001',
        channel: 'mobile_app',
      };

      await engine.recommend(request);

      expect(deps.frequencyService.incrementCounter).toHaveBeenCalledWith('client-001', 'credit');
      expect(deps.interactionService.recordInteraction).toHaveBeenCalledWith(
        expect.objectContaining({
          clientId: 'client-001',
          campaignId: 'camp-001',
          actionType: 'impression',
          channel: 'mobile_app',
        }),
      );
    });

    it('should emit metrics and log decision on successful offer selection', async () => {
      const deps = createDeps();
      const engine = new DefaultDecisionEngine(deps);

      const request: RecommendationRequest = {
        clientId: 'client-001',
        channel: 'mobile_app',
      };

      await engine.recommend(request);

      expect(deps.metricsEmitter.emitOfferServed).toHaveBeenCalled();
      expect(deps.metricsEmitter.emitLatency).toHaveBeenCalled();
      expect(deps.metricsEmitter.emitThroughput).toHaveBeenCalledWith(1);
      expect(deps.decisionLogger.logDecision).toHaveBeenCalledWith(
        expect.objectContaining({
          clientId: 'client-001',
          selectedCampaignId: 'camp-001',
          reason: 'offer_selected',
        }),
      );
    });

    it('should use fail-open when frequency check throws an error', async () => {
      const frequencyService = createMockFrequencyService();
      (frequencyService.checkLimits as jest.Mock).mockRejectedValue(new Error('DynamoDB timeout'));

      const deps = createDeps({ frequencyService });
      const engine = new DefaultDecisionEngine(deps);

      const request: RecommendationRequest = {
        clientId: 'client-001',
        channel: 'mobile_app',
      };

      const response = await engine.recommend(request);

      // Fail-open: campaign is allowed even though frequency check failed
      expect(response.reason).toBe('offer_selected');
      expect(response.offer).toBeDefined();
    });
  });

  describe('evaluateCampaigns()', () => {
    it('should filter out campaigns with status other than active', () => {
      const deps = createDeps();
      const engine = new DefaultDecisionEngine(deps);

      const campaigns = [
        createMockCampaign({ campaignId: 'c1', status: 'active' }),
        createMockCampaign({ campaignId: 'c2', status: 'paused' }),
        createMockCampaign({ campaignId: 'c3', status: 'draft' }),
        createMockCampaign({ campaignId: 'c4', status: 'completed' }),
      ];

      const profile = createMockClientProfile();
      const eligible = engine.evaluateCampaigns(profile, campaigns);

      expect(eligible.length).toBe(1);
      expect(eligible[0].campaignId).toBe('c1');
    });

    it('should filter out campaigns outside their date range', () => {
      const deps = createDeps();
      const engine = new DefaultDecisionEngine(deps);

      const pastCampaign = createMockCampaign({
        campaignId: 'past',
        startDate: '2020-01-01T00:00:00Z',
        endDate: '2020-12-31T23:59:59Z',
      });
      const futureCampaign = createMockCampaign({
        campaignId: 'future',
        startDate: '2099-01-01T00:00:00Z',
        endDate: '2099-12-31T23:59:59Z',
      });
      const currentCampaign = createMockCampaign({ campaignId: 'current' });

      const profile = createMockClientProfile();
      const eligible = engine.evaluateCampaigns(profile, [pastCampaign, futureCampaign, currentCampaign]);

      expect(eligible.length).toBe(1);
      expect(eligible[0].campaignId).toBe('current');
    });

    it('should filter out campaigns that fail eligibility evaluation', () => {
      const campaignManager = createMockCampaignManager();
      (campaignManager.evaluateEligibility as jest.Mock)
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(false);

      const deps = createDeps({ campaignManager });
      const engine = new DefaultDecisionEngine(deps);

      const campaigns = [
        createMockCampaign({ campaignId: 'eligible' }),
        createMockCampaign({ campaignId: 'not-eligible' }),
      ];

      const profile = createMockClientProfile();
      const eligible = engine.evaluateCampaigns(profile, campaigns);

      expect(eligible.length).toBe(1);
      expect(eligible[0].campaignId).toBe('eligible');
    });
  });

  describe('selectBestOffer()', () => {
    it('should select campaign with highest propensity score', () => {
      const campaigns = [
        createMockCampaign({ campaignId: 'c1', priority: 50, minScoreThreshold: 0.1 }),
        createMockCampaign({ campaignId: 'c2', priority: 60, minScoreThreshold: 0.1 }),
        createMockCampaign({ campaignId: 'c3', priority: 70, minScoreThreshold: 0.1 }),
      ];

      const scores: CampaignScore[] = [
        { campaignId: 'c1', propensityScore: 0.7, confidence: 0.9 },
        { campaignId: 'c2', propensityScore: 0.9, confidence: 0.8 },
        { campaignId: 'c3', propensityScore: 0.5, confidence: 0.7 },
      ];

      const deps = createDeps({ campaignManager: createMockCampaignManager(campaigns) });
      const engine = new DefaultDecisionEngine(deps);

      const offer = engine.selectBestOffer(scores, campaigns);

      expect(offer).not.toBeNull();
      expect(offer!.campaignId).toBe('c2');
      expect(offer!.propensityScore).toBe(0.9);
    });

    it('should break ties by priority (higher priority wins)', () => {
      const campaigns = [
        createMockCampaign({ campaignId: 'c1', priority: 30, minScoreThreshold: 0.1 }),
        createMockCampaign({ campaignId: 'c2', priority: 80, minScoreThreshold: 0.1 }),
        createMockCampaign({ campaignId: 'c3', priority: 50, minScoreThreshold: 0.1 }),
      ];

      const scores: CampaignScore[] = [
        { campaignId: 'c1', propensityScore: 0.8, confidence: 0.9 },
        { campaignId: 'c2', propensityScore: 0.8, confidence: 0.8 },
        { campaignId: 'c3', propensityScore: 0.8, confidence: 0.7 },
      ];

      const deps = createDeps({ campaignManager: createMockCampaignManager(campaigns) });
      const engine = new DefaultDecisionEngine(deps);

      const offer = engine.selectBestOffer(scores, campaigns);

      expect(offer).not.toBeNull();
      expect(offer!.campaignId).toBe('c2');
      expect(offer!.priority).toBe(80);
    });

    it('should return null when all scores are below threshold', () => {
      const campaigns = [
        createMockCampaign({ campaignId: 'c1', minScoreThreshold: 0.9 }),
      ];

      const scores: CampaignScore[] = [
        { campaignId: 'c1', propensityScore: 0.5, confidence: 0.8 },
      ];

      const deps = createDeps({ campaignManager: createMockCampaignManager(campaigns) });
      const engine = new DefaultDecisionEngine(deps);

      const offer = engine.selectBestOffer(scores, campaigns);

      expect(offer).toBeNull();
    });

    it('should return null when filteredScores is empty', () => {
      const deps = createDeps();
      const engine = new DefaultDecisionEngine(deps);

      const offer = engine.selectBestOffer([], []);

      expect(offer).toBeNull();
    });

    it('should include correct offer content in selected offer', () => {
      const campaign = createMockCampaign({
        campaignId: 'c1',
        name: 'Premium Credit Card',
        priority: 75,
        minScoreThreshold: 0.1,
        offerContent: {
          title: 'Premium Card',
          description: 'Get our premium card',
          imageUrl: 'https://example.com/card.png',
          ctaText: 'Apply',
          ctaUrl: '/apply/premium',
        },
      });

      const scores: CampaignScore[] = [
        { campaignId: 'c1', propensityScore: 0.9, confidence: 0.95 },
      ];

      const deps = createDeps({ campaignManager: createMockCampaignManager([campaign]) });
      const engine = new DefaultDecisionEngine(deps);

      const offer = engine.selectBestOffer(scores, [campaign]);

      expect(offer).not.toBeNull();
      expect(offer!.campaignName).toBe('Premium Credit Card');
      expect(offer!.offerContent.title).toBe('Premium Card');
      expect(offer!.offerContent.ctaUrl).toBe('/apply/premium');
    });
  });

  describe('applyFrequencyRules()', () => {
    it('should allow campaigns whose category passes frequency check', async () => {
      const campaigns = [
        createMockCampaign({ campaignId: 'c1', category: 'credit' }),
        createMockCampaign({ campaignId: 'c2', category: 'insurance' }),
      ];
      const campaignManager = createMockCampaignManager(campaigns);
      const frequencyService = createMockFrequencyService(true);

      const deps = createDeps({ campaignManager, frequencyService });
      const engine = new DefaultDecisionEngine(deps);

      const scores: CampaignScore[] = [
        { campaignId: 'c1', propensityScore: 0.7, confidence: 0.9 },
        { campaignId: 'c2', propensityScore: 0.6, confidence: 0.8 },
      ];

      const filtered = await engine.applyFrequencyRules('client-001', scores);

      expect(filtered.length).toBe(2);
    });

    it('should filter out campaigns whose category exceeds frequency limits', async () => {
      const campaigns = [
        createMockCampaign({ campaignId: 'c1', category: 'credit' }),
        createMockCampaign({ campaignId: 'c2', category: 'insurance' }),
      ];
      const campaignManager = createMockCampaignManager(campaigns);
      const frequencyService = createMockFrequencyService();
      (frequencyService.checkLimits as jest.Mock)
        .mockResolvedValueOnce({ isAllowed: false, reason: 'daily_limit', remainingDaily: 0, remainingWeekly: 5, remainingMonthly: 20 })
        .mockResolvedValueOnce({ isAllowed: true, remainingDaily: 3, remainingWeekly: 10, remainingMonthly: 30 });

      const deps = createDeps({ campaignManager, frequencyService });
      const engine = new DefaultDecisionEngine(deps);

      const scores: CampaignScore[] = [
        { campaignId: 'c1', propensityScore: 0.7, confidence: 0.9 },
        { campaignId: 'c2', propensityScore: 0.6, confidence: 0.8 },
      ];

      const filtered = await engine.applyFrequencyRules('client-001', scores);

      expect(filtered.length).toBe(1);
      expect(filtered[0].campaignId).toBe('c2');
    });
  });
});

describe('createHandler()', () => {
  it('should return 400 when body is missing', async () => {
    const deps = createDeps();
    const engine = new DefaultDecisionEngine(deps);
    const handler = createHandler(engine);

    const event = { body: null } as unknown as APIGatewayProxyEvent;
    const result = await handler(event);

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error).toBe('Request body is required');
  });

  it('should return 400 when clientId is missing', async () => {
    const deps = createDeps();
    const engine = new DefaultDecisionEngine(deps);
    const handler = createHandler(engine);

    const event = { body: JSON.stringify({ channel: 'web' }) } as unknown as APIGatewayProxyEvent;
    const result = await handler(event);

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error).toBe('clientId and channel are required');
  });

  it('should return 400 when channel is invalid', async () => {
    const deps = createDeps();
    const engine = new DefaultDecisionEngine(deps);
    const handler = createHandler(engine);

    const event = { body: JSON.stringify({ clientId: 'c1', channel: 'email' }) } as unknown as APIGatewayProxyEvent;
    const result = await handler(event);

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error).toBe('channel must be "mobile_app" or "web"');
  });

  it('should return 200 with recommendation response on success', async () => {
    const deps = createDeps();
    const engine = new DefaultDecisionEngine(deps);
    const handler = createHandler(engine);

    const event = {
      body: JSON.stringify({ clientId: 'client-001', channel: 'mobile_app' }),
    } as unknown as APIGatewayProxyEvent;

    const result = await handler(event);

    expect(result.statusCode).toBe(200);
    const response = JSON.parse(result.body);
    expect(response.clientId).toBe('client-001');
    expect(response.reason).toBe('offer_selected');
    expect(response.offer).toBeDefined();
  });

  it('should return 500 when engine throws an error', async () => {
    const deps = createDeps();
    const featureStoreClient = deps.featureStoreClient;
    (featureStoreClient.getClientProfile as jest.Mock).mockRejectedValue(new Error('DynamoDB unavailable'));

    const engine = new DefaultDecisionEngine(deps);
    const handler = createHandler(engine);

    const event = {
      body: JSON.stringify({ clientId: 'client-001', channel: 'web' }),
    } as unknown as APIGatewayProxyEvent;

    const result = await handler(event);

    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body).error).toBe('DynamoDB unavailable');
  });
});
