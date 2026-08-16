import {
  SageMakerScoringService,
  ModelHealthStatus,
} from '../../src/services/scoring-service';
import { ScoringRequest, CampaignConfig, ClientProfile } from '../../lib/types';

/**
 * Mock SageMaker Runtime client that can be configured to succeed or fail.
 */
function createMockRuntimeClient(options: {
  shouldFail?: boolean;
  response?: object;
  failAfter?: number;
}) {
  let callCount = 0;
  const defaultResponse = {
    scores: [
      { campaignId: 'camp-1', propensityScore: 0.85, confidence: 0.9 },
      { campaignId: 'camp-2', propensityScore: 0.45, confidence: 0.7 },
    ],
    modelVersion: 'v1.2.3',
  };

  return {
    send: jest.fn().mockImplementation(() => {
      callCount++;
      if (options.shouldFail || (options.failAfter !== undefined && callCount > options.failAfter)) {
        return Promise.reject(new Error('SageMaker endpoint unavailable'));
      }
      const body = JSON.stringify(options.response ?? defaultResponse);
      return Promise.resolve({
        Body: new TextEncoder().encode(body),
      });
    }),
  };
}

/**
 * Mock SageMaker client for DescribeEndpoint.
 */
function createMockSageMakerClient(options: {
  status?: string;
  instanceCount?: number;
  shouldFail?: boolean;
}) {
  return {
    send: jest.fn().mockImplementation(() => {
      if (options.shouldFail) {
        return Promise.reject(new Error('DescribeEndpoint failed'));
      }
      return Promise.resolve({
        EndpointStatus: options.status ?? 'InService',
        ProductionVariants: [
          { CurrentInstanceCount: options.instanceCount ?? 2 },
        ],
        LastModifiedTime: new Date('2024-01-15T10:00:00Z'),
      });
    }),
  };
}

function buildScoringRequest(): ScoringRequest {
  const clientFeatures: ClientProfile = {
    clientId: 'client-123',
    demographics: { age: 35, region: 'EU' },
    products: { hasCredit: true },
    behavior: { loginCount: 10 },
    session: { currentPage: 'dashboard' },
  };

  const campaigns: CampaignConfig[] = [
    {
      campaignId: 'camp-1',
      name: 'Credit Campaign',
      status: 'active',
      category: 'credit',
      segmentCriteria: {},
      eligibilityRules: [],
      priority: 80,
      startDate: '2024-01-01T00:00:00Z',
      endDate: '2024-12-31T23:59:59Z',
      offerContent: { title: 'Offer', description: 'Desc', ctaText: 'CTA', ctaUrl: '/offer' },
      minScoreThreshold: 0.3,
      createdAt: '2024-01-01T00:00:00Z',
      updatedAt: '2024-01-01T00:00:00Z',
    },
    {
      campaignId: 'camp-2',
      name: 'Insurance Campaign',
      status: 'active',
      category: 'insurance',
      segmentCriteria: {},
      eligibilityRules: [],
      priority: 50,
      startDate: '2024-01-01T00:00:00Z',
      endDate: '2024-12-31T23:59:59Z',
      offerContent: { title: 'Offer2', description: 'Desc2', ctaText: 'CTA2', ctaUrl: '/offer2' },
      minScoreThreshold: 0.2,
      createdAt: '2024-01-01T00:00:00Z',
      updatedAt: '2024-01-01T00:00:00Z',
    },
  ];

  return {
    clientId: 'client-123',
    clientFeatures,
    campaigns,
  };
}

describe('SageMakerScoringService', () => {
  describe('getScores - successful invocation', () => {
    it('should return parsed scores from SageMaker', async () => {
      const runtimeClient = createMockRuntimeClient({});
      const sagemakerClient = createMockSageMakerClient({});

      const service = new SageMakerScoringService(
        'test-endpoint',
        runtimeClient as any,
        sagemakerClient as any,
      );

      const request = buildScoringRequest();
      const response = await service.getScores(request);

      expect(response.clientId).toBe('client-123');
      expect(response.scores).toHaveLength(2);
      expect(response.scores[0].campaignId).toBe('camp-1');
      expect(response.scores[0].propensityScore).toBe(0.85);
      expect(response.scores[0].confidence).toBe(0.9);
      expect(response.scores[1].campaignId).toBe('camp-2');
      expect(response.modelVersion).toBe('v1.2.3');
      expect(response.inferenceLatencyMs).toBeGreaterThanOrEqual(0);
    });

    it('should clamp scores to [0, 1] range', async () => {
      const runtimeClient = createMockRuntimeClient({
        response: {
          scores: [
            { campaignId: 'camp-1', propensityScore: 1.5, confidence: -0.1 },
            { campaignId: 'camp-2', propensityScore: -0.3, confidence: 2.0 },
          ],
          modelVersion: 'v1.0',
        },
      });
      const sagemakerClient = createMockSageMakerClient({});

      const service = new SageMakerScoringService(
        'test-endpoint',
        runtimeClient as any,
        sagemakerClient as any,
      );

      const response = await service.getScores(buildScoringRequest());

      expect(response.scores[0].propensityScore).toBe(1.0);
      expect(response.scores[0].confidence).toBe(0);
      expect(response.scores[1].propensityScore).toBe(0);
      expect(response.scores[1].confidence).toBe(1.0);
    });
  });

  describe('getScores - circuit breaker', () => {
    it('should open circuit after 5 failures within 30s window', async () => {
      const runtimeClient = createMockRuntimeClient({ shouldFail: true });
      const sagemakerClient = createMockSageMakerClient({});

      const service = new SageMakerScoringService(
        'test-endpoint',
        runtimeClient as any,
        sagemakerClient as any,
        { failureThreshold: 5, failureWindowMs: 30000, recoveryTimeoutMs: 60000 },
      );

      const request = buildScoringRequest();

      // First 4 failures keep circuit closed (they throw)
      for (let i = 0; i < 4; i++) {
        await expect(service.getScores(request)).rejects.toThrow();
      }
      expect(service.getCircuitState()).toBe('CLOSED');

      // 5th failure opens the circuit but still throws (the failure that opened it)
      await expect(service.getScores(request)).rejects.toThrow();
      expect(service.getCircuitState()).toBe('OPEN');

      // 6th call uses fallback (circuit is open)
      const fallback = await service.getScores(request);
      expect(fallback.modelVersion).toBe('fallback-priority');
      expect(fallback.scores[0].propensityScore).toBe(0.8); // priority 80 / 100
      expect(fallback.scores[1].propensityScore).toBe(0.5); // priority 50 / 100
    });

    it('should transition to HALF_OPEN after recovery timeout', async () => {
      const runtimeClient = createMockRuntimeClient({ shouldFail: true });
      const sagemakerClient = createMockSageMakerClient({});

      const service = new SageMakerScoringService(
        'test-endpoint',
        runtimeClient as any,
        sagemakerClient as any,
        { failureThreshold: 5, failureWindowMs: 30000, recoveryTimeoutMs: 100 },
      );

      const request = buildScoringRequest();

      // Open the circuit
      for (let i = 0; i < 5; i++) {
        await expect(service.getScores(request)).rejects.toThrow();
      }
      expect(service.getCircuitState()).toBe('OPEN');

      // Wait for recovery timeout
      await new Promise((resolve) => setTimeout(resolve, 150));

      // Next call should attempt recovery (half-open) but will still fail
      // Since it fails in half-open, it goes back to OPEN and returns fallback
      const fallback = await service.getScores(request);
      expect(fallback.modelVersion).toBe('fallback-priority');
      expect(service.getCircuitState()).toBe('OPEN');
    });

    it('should close circuit on successful call in HALF_OPEN state', async () => {
      let shouldFail = true;
      const runtimeClient = {
        send: jest.fn().mockImplementation(() => {
          if (shouldFail) {
            return Promise.reject(new Error('fail'));
          }
          return Promise.resolve({
            Body: new TextEncoder().encode(
              JSON.stringify({
                scores: [{ campaignId: 'camp-1', propensityScore: 0.9, confidence: 0.95 }],
                modelVersion: 'v2.0',
              }),
            ),
          });
        }),
      };
      const sagemakerClient = createMockSageMakerClient({});

      const service = new SageMakerScoringService(
        'test-endpoint',
        runtimeClient as any,
        sagemakerClient as any,
        { failureThreshold: 5, failureWindowMs: 30000, recoveryTimeoutMs: 100 },
      );

      const request = buildScoringRequest();

      // Open the circuit
      for (let i = 0; i < 5; i++) {
        await expect(service.getScores(request)).rejects.toThrow();
      }
      expect(service.getCircuitState()).toBe('OPEN');

      // Wait for recovery timeout, then make it succeed
      await new Promise((resolve) => setTimeout(resolve, 150));
      shouldFail = false;

      const response = await service.getScores(request);
      expect(response.modelVersion).toBe('v2.0');
      expect(service.getCircuitState()).toBe('CLOSED');
    });

    it('should return fallback scores based on priority when circuit is open', async () => {
      const runtimeClient = createMockRuntimeClient({ shouldFail: true });
      const sagemakerClient = createMockSageMakerClient({});

      const service = new SageMakerScoringService(
        'test-endpoint',
        runtimeClient as any,
        sagemakerClient as any,
        { failureThreshold: 5, failureWindowMs: 30000, recoveryTimeoutMs: 60000 },
      );

      const request = buildScoringRequest();

      // Open the circuit
      for (let i = 0; i < 5; i++) {
        await expect(service.getScores(request)).rejects.toThrow();
      }

      const fallback = await service.getScores(request);
      expect(fallback.modelVersion).toBe('fallback-priority');
      expect(fallback.scores).toHaveLength(2);
      // Priority 80 → 0.8, Priority 50 → 0.5
      expect(fallback.scores[0].propensityScore).toBe(0.8);
      expect(fallback.scores[1].propensityScore).toBe(0.5);
      // Confidence is 0 in fallback mode
      expect(fallback.scores[0].confidence).toBe(0);
      expect(fallback.scores[1].confidence).toBe(0);
    });
  });

  describe('getModelHealth', () => {
    it('should return healthy status when endpoint is InService', async () => {
      const runtimeClient = createMockRuntimeClient({});
      const sagemakerClient = createMockSageMakerClient({
        status: 'InService',
        instanceCount: 3,
      });

      const service = new SageMakerScoringService(
        'test-endpoint',
        runtimeClient as any,
        sagemakerClient as any,
      );

      const health = await service.getModelHealth();

      expect(health.endpointName).toBe('test-endpoint');
      expect(health.status).toBe('InService');
      expect(health.instanceCount).toBe(3);
      expect(health.isHealthy).toBe(true);
      expect(health.lastModified).toEqual(new Date('2024-01-15T10:00:00Z'));
    });

    it('should return unhealthy status when endpoint is not InService', async () => {
      const runtimeClient = createMockRuntimeClient({});
      const sagemakerClient = createMockSageMakerClient({
        status: 'Updating',
        instanceCount: 2,
      });

      const service = new SageMakerScoringService(
        'test-endpoint',
        runtimeClient as any,
        sagemakerClient as any,
      );

      const health = await service.getModelHealth();

      expect(health.status).toBe('Updating');
      expect(health.isHealthy).toBe(false);
    });

    it('should return error status when DescribeEndpoint fails', async () => {
      const runtimeClient = createMockRuntimeClient({});
      const sagemakerClient = createMockSageMakerClient({ shouldFail: true });

      const service = new SageMakerScoringService(
        'test-endpoint',
        runtimeClient as any,
        sagemakerClient as any,
      );

      const health = await service.getModelHealth();

      expect(health.status).toBe('Error');
      expect(health.instanceCount).toBe(0);
      expect(health.isHealthy).toBe(false);
    });
  });
});
