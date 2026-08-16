import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  DynamoCampaignManager,
  CreateCampaignInput,
} from '../../src/services/campaign-manager';
import { CampaignConfig, ClientProfile } from '../../lib/types';

// We'll create a minimal mock approach without aws-sdk-client-mock
// since it may not be installed. Instead we use a manual mock.

/**
 * Creates a mock DynamoDBDocumentClient that records commands and returns
 * pre-configured responses.
 */
function createMockDocClient() {
  const sentCommands: Array<{ name: string; input: unknown }> = [];
  let responses: Array<{ Items?: unknown[]; Item?: unknown; Attributes?: unknown }> = [];
  let responseIndex = 0;

  const mockSend = jest.fn().mockImplementation((command: any) => {
    const commandName = command.constructor.name;
    sentCommands.push({ name: commandName, input: command.input });

    const response = responses[responseIndex] ?? {};
    responseIndex++;
    return Promise.resolve(response);
  });

  const docClient = {
    send: mockSend,
  } as unknown as DynamoDBDocumentClient;

  return {
    docClient,
    sentCommands,
    mockSend,
    setResponses(r: Array<{ Items?: unknown[]; Item?: unknown; Attributes?: unknown }>) {
      responses = r;
      responseIndex = 0;
    },
    resetCommands() {
      sentCommands.length = 0;
      responseIndex = 0;
    },
  };
}

function createSampleCampaignInput(): CreateCampaignInput {
  return {
    name: 'Summer Credit Card Promo',
    category: 'credit',
    segmentCriteria: {
      ageRange: { min: 25, max: 55 },
      products: ['savings_account'],
      regions: ['Madrid', 'Barcelona'],
    },
    eligibilityRules: [
      { field: 'demographics.age', operator: 'gte', value: 25 },
      { field: 'behavior.monthlyTransactions', operator: 'gt', value: 5 },
    ],
    priority: 80,
    startDate: '2024-01-01T00:00:00.000Z',
    endDate: '2024-12-31T23:59:59.999Z',
    offerContent: {
      title: 'Premium Credit Card',
      description: 'Get our premium credit card with 0% APR for 12 months',
      ctaText: 'Apply Now',
      ctaUrl: '/offers/premium-cc',
    },
    minScoreThreshold: 0.3,
  };
}

function createSampleCampaign(overrides?: Partial<CampaignConfig>): CampaignConfig {
  return {
    campaignId: 'camp_test123',
    name: 'Summer Credit Card Promo',
    status: 'draft',
    category: 'credit',
    segmentCriteria: {
      ageRange: { min: 25, max: 55 },
      products: ['savings_account'],
      regions: ['Madrid', 'Barcelona'],
    },
    eligibilityRules: [
      { field: 'demographics.age', operator: 'gte', value: 25 },
      { field: 'behavior.monthlyTransactions', operator: 'gt', value: 5 },
    ],
    priority: 80,
    startDate: '2024-01-01T00:00:00.000Z',
    endDate: '2024-12-31T23:59:59.999Z',
    offerContent: {
      title: 'Premium Credit Card',
      description: 'Get our premium credit card with 0% APR for 12 months',
      ctaText: 'Apply Now',
      ctaUrl: '/offers/premium-cc',
    },
    minScoreThreshold: 0.3,
    createdAt: '2024-06-01T10:00:00.000Z',
    updatedAt: '2024-06-01T10:00:00.000Z',
    ...overrides,
  };
}

function createSampleClientProfile(overrides?: Partial<ClientProfile>): ClientProfile {
  return {
    clientId: 'client-001',
    demographics: { age: 35, region: 'Madrid', income: 50000 },
    products: { activeProducts: ['savings_account', 'debit_card'] },
    behavior: { monthlyTransactions: 15, lastLogin: '2024-06-15' },
    session: { currentPage: '/dashboard', deviceType: 'mobile' },
    ...overrides,
  };
}

describe('DynamoCampaignManager', () => {
  const TABLE_NAME = 'Campaigns';
  const GSI_NAME = 'status-priority-index';

  let mock: ReturnType<typeof createMockDocClient>;
  let manager: DynamoCampaignManager;

  beforeEach(() => {
    mock = createMockDocClient();
    manager = new DynamoCampaignManager(TABLE_NAME, GSI_NAME, mock.docClient);
  });

  describe('createCampaign', () => {
    it('should create a campaign in draft status with generated ID and timestamps', async () => {
      mock.setResponses([{}]); // PutCommand response

      const input = createSampleCampaignInput();
      const result = await manager.createCampaign(input);

      expect(result.status).toBe('draft');
      expect(result.campaignId).toMatch(/^camp_/);
      expect(result.name).toBe(input.name);
      expect(result.category).toBe(input.category);
      expect(result.priority).toBe(input.priority);
      expect(result.createdAt).toBeDefined();
      expect(result.updatedAt).toBeDefined();
      expect(result.createdAt).toBe(result.updatedAt);

      // Verify PutCommand was sent
      expect(mock.sentCommands).toHaveLength(1);
      expect(mock.sentCommands[0].name).toBe('PutCommand');
    });

    it('should preserve all campaign attributes in the created record', async () => {
      mock.setResponses([{}]);

      const input = createSampleCampaignInput();
      const result = await manager.createCampaign(input);

      expect(result.segmentCriteria).toEqual(input.segmentCriteria);
      expect(result.eligibilityRules).toEqual(input.eligibilityRules);
      expect(result.offerContent).toEqual(input.offerContent);
      expect(result.minScoreThreshold).toBe(input.minScoreThreshold);
      expect(result.startDate).toBe(input.startDate);
      expect(result.endDate).toBe(input.endDate);
    });
  });

  describe('getCampaign', () => {
    it('should return the campaign when it exists', async () => {
      const campaign = createSampleCampaign();
      mock.setResponses([{ Item: campaign }]);

      const result = await manager.getCampaign('camp_test123');

      expect(result).toEqual(campaign);
      expect(mock.sentCommands[0].name).toBe('GetCommand');
    });

    it('should return null when campaign does not exist', async () => {
      mock.setResponses([{}]); // No Item

      const result = await manager.getCampaign('nonexistent');

      expect(result).toBeNull();
    });
  });

  describe('updateCampaign', () => {
    it('should update campaign attributes when in draft status', async () => {
      const campaign = createSampleCampaign({ status: 'draft' });
      const updatedCampaign = { ...campaign, name: 'Updated Name', updatedAt: '2024-06-02T10:00:00.000Z' };

      mock.setResponses([
        { Item: campaign }, // getCampaign
        { Attributes: updatedCampaign }, // UpdateCommand
      ]);

      const result = await manager.updateCampaign('camp_test123', { name: 'Updated Name' });

      expect(result.name).toBe('Updated Name');
    });

    it('should update campaign attributes when in paused status', async () => {
      const campaign = createSampleCampaign({ status: 'paused' });
      const updatedCampaign = { ...campaign, priority: 90, updatedAt: '2024-06-02T10:00:00.000Z' };

      mock.setResponses([
        { Item: campaign },
        { Attributes: updatedCampaign },
      ]);

      const result = await manager.updateCampaign('camp_test123', { priority: 90 });

      expect(result.priority).toBe(90);
    });

    it('should throw error when campaign is active', async () => {
      const campaign = createSampleCampaign({ status: 'active' });
      mock.setResponses([{ Item: campaign }]);

      await expect(manager.updateCampaign('camp_test123', { name: 'New' }))
        .rejects.toThrow("Cannot update campaign in 'active' status");
    });

    it('should throw error when campaign does not exist', async () => {
      mock.setResponses([{}]); // No Item

      await expect(manager.updateCampaign('nonexistent', { name: 'New' }))
        .rejects.toThrow('Campaign nonexistent not found');
    });

    it('should return existing campaign when no updates provided', async () => {
      const campaign = createSampleCampaign({ status: 'draft' });
      mock.setResponses([{ Item: campaign }]);

      const result = await manager.updateCampaign('camp_test123', {});

      expect(result).toEqual(campaign);
      // Only the GetCommand should have been sent
      expect(mock.sentCommands).toHaveLength(1);
    });
  });

  describe('activateCampaign', () => {
    it('should activate a draft campaign', async () => {
      const campaign = createSampleCampaign({ status: 'draft' });
      const activated = { ...campaign, status: 'active', updatedAt: '2024-06-02T10:00:00.000Z' };

      mock.setResponses([
        { Item: campaign },
        { Attributes: activated },
      ]);

      const result = await manager.activateCampaign('camp_test123');

      expect(result.status).toBe('active');
    });

    it('should activate a paused campaign (resume)', async () => {
      const campaign = createSampleCampaign({ status: 'paused' });
      const activated = { ...campaign, status: 'active', updatedAt: '2024-06-02T10:00:00.000Z' };

      mock.setResponses([
        { Item: campaign },
        { Attributes: activated },
      ]);

      const result = await manager.activateCampaign('camp_test123');

      expect(result.status).toBe('active');
    });

    it('should throw error when trying to activate a completed campaign', async () => {
      const campaign = createSampleCampaign({ status: 'completed' });
      mock.setResponses([{ Item: campaign }]);

      await expect(manager.activateCampaign('camp_test123'))
        .rejects.toThrow("Cannot transition campaign from 'completed' to 'active'");
    });
  });

  describe('pauseCampaign', () => {
    it('should pause an active campaign', async () => {
      const campaign = createSampleCampaign({ status: 'active' });
      const paused = { ...campaign, status: 'paused', updatedAt: '2024-06-02T10:00:00.000Z' };

      mock.setResponses([
        { Item: campaign },
        { Attributes: paused },
      ]);

      const result = await manager.pauseCampaign('camp_test123');

      expect(result.status).toBe('paused');
    });

    it('should throw error when trying to pause a draft campaign', async () => {
      const campaign = createSampleCampaign({ status: 'draft' });
      mock.setResponses([{ Item: campaign }]);

      await expect(manager.pauseCampaign('camp_test123'))
        .rejects.toThrow("Cannot transition campaign from 'draft' to 'paused'");
    });
  });

  describe('completeCampaign', () => {
    it('should complete an active campaign', async () => {
      const campaign = createSampleCampaign({ status: 'active' });
      const completed = { ...campaign, status: 'completed', updatedAt: '2024-06-02T10:00:00.000Z' };

      mock.setResponses([
        { Item: campaign },
        { Attributes: completed },
      ]);

      const result = await manager.completeCampaign('camp_test123');

      expect(result.status).toBe('completed');
    });

    it('should complete a paused campaign', async () => {
      const campaign = createSampleCampaign({ status: 'paused' });
      const completed = { ...campaign, status: 'completed', updatedAt: '2024-06-02T10:00:00.000Z' };

      mock.setResponses([
        { Item: campaign },
        { Attributes: completed },
      ]);

      const result = await manager.completeCampaign('camp_test123');

      expect(result.status).toBe('completed');
    });

    it('should throw error when trying to complete a draft campaign', async () => {
      const campaign = createSampleCampaign({ status: 'draft' });
      mock.setResponses([{ Item: campaign }]);

      await expect(manager.completeCampaign('camp_test123'))
        .rejects.toThrow("Cannot transition campaign from 'draft' to 'completed'");
    });
  });

  describe('getActiveCampaigns', () => {
    it('should query GSI with status=active and filter by current date', async () => {
      const activeCampaign = createSampleCampaign({ status: 'active' });
      mock.setResponses([{ Items: [activeCampaign] }]);

      const result = await manager.getActiveCampaigns();

      expect(result).toHaveLength(1);
      expect(result[0].status).toBe('active');

      // Verify the QueryCommand was used with the GSI
      const cmd = mock.sentCommands[0];
      expect(cmd.name).toBe('QueryCommand');
      expect((cmd.input as any).IndexName).toBe(GSI_NAME);
      expect((cmd.input as any).KeyConditionExpression).toContain(':status');
      expect((cmd.input as any).FilterExpression).toContain('#startDate');
      expect((cmd.input as any).FilterExpression).toContain('#endDate');
    });

    it('should return empty array when no active campaigns exist', async () => {
      mock.setResponses([{ Items: [] }]);

      const result = await manager.getActiveCampaigns();

      expect(result).toHaveLength(0);
    });

    it('should return empty array when response has no Items', async () => {
      mock.setResponses([{}]);

      const result = await manager.getActiveCampaigns();

      expect(result).toHaveLength(0);
    });
  });

  describe('evaluateEligibility', () => {
    describe('segment criteria', () => {
      it('should pass when client matches all segment criteria', () => {
        const profile = createSampleClientProfile();
        const campaign = createSampleCampaign();

        const result = manager.evaluateEligibility(profile, campaign);

        expect(result).toBe(true);
      });

      it('should fail when client age is below range', () => {
        const profile = createSampleClientProfile({
          demographics: { age: 20, region: 'Madrid', income: 50000 },
        });
        const campaign = createSampleCampaign();

        const result = manager.evaluateEligibility(profile, campaign);

        expect(result).toBe(false);
      });

      it('should fail when client age is above range', () => {
        const profile = createSampleClientProfile({
          demographics: { age: 60, region: 'Madrid', income: 50000 },
        });
        const campaign = createSampleCampaign();

        const result = manager.evaluateEligibility(profile, campaign);

        expect(result).toBe(false);
      });

      it('should fail when client does not have required products', () => {
        const profile = createSampleClientProfile({
          products: { activeProducts: ['debit_card'] }, // missing savings_account
        });
        const campaign = createSampleCampaign();

        const result = manager.evaluateEligibility(profile, campaign);

        expect(result).toBe(false);
      });

      it('should fail when client is not in an eligible region', () => {
        const profile = createSampleClientProfile({
          demographics: { age: 35, region: 'Valencia', income: 50000 },
        });
        const campaign = createSampleCampaign();

        const result = manager.evaluateEligibility(profile, campaign);

        expect(result).toBe(false);
      });

      it('should fail when age is missing from demographics', () => {
        const profile = createSampleClientProfile({
          demographics: { region: 'Madrid', income: 50000 },
        });
        const campaign = createSampleCampaign();

        const result = manager.evaluateEligibility(profile, campaign);

        expect(result).toBe(false);
      });

      it('should pass when no segment criteria are defined', () => {
        const profile = createSampleClientProfile();
        const campaign = createSampleCampaign({
          segmentCriteria: {},
          eligibilityRules: [],
        });

        const result = manager.evaluateEligibility(profile, campaign);

        expect(result).toBe(true);
      });
    });

    describe('eligibility rules', () => {
      it('should evaluate eq operator correctly', () => {
        const profile = createSampleClientProfile();
        const campaign = createSampleCampaign({
          segmentCriteria: {},
          eligibilityRules: [{ field: 'demographics.region', operator: 'eq', value: 'Madrid' }],
        });

        expect(manager.evaluateEligibility(profile, campaign)).toBe(true);

        const campaign2 = createSampleCampaign({
          segmentCriteria: {},
          eligibilityRules: [{ field: 'demographics.region', operator: 'eq', value: 'Barcelona' }],
        });

        expect(manager.evaluateEligibility(profile, campaign2)).toBe(false);
      });

      it('should evaluate neq operator correctly', () => {
        const profile = createSampleClientProfile();
        const campaign = createSampleCampaign({
          segmentCriteria: {},
          eligibilityRules: [{ field: 'demographics.region', operator: 'neq', value: 'Barcelona' }],
        });

        expect(manager.evaluateEligibility(profile, campaign)).toBe(true);
      });

      it('should evaluate gt operator correctly', () => {
        const profile = createSampleClientProfile();
        const campaign = createSampleCampaign({
          segmentCriteria: {},
          eligibilityRules: [{ field: 'behavior.monthlyTransactions', operator: 'gt', value: 10 }],
        });

        expect(manager.evaluateEligibility(profile, campaign)).toBe(true);

        const campaign2 = createSampleCampaign({
          segmentCriteria: {},
          eligibilityRules: [{ field: 'behavior.monthlyTransactions', operator: 'gt', value: 20 }],
        });

        expect(manager.evaluateEligibility(profile, campaign2)).toBe(false);
      });

      it('should evaluate lt operator correctly', () => {
        const profile = createSampleClientProfile();
        const campaign = createSampleCampaign({
          segmentCriteria: {},
          eligibilityRules: [{ field: 'demographics.age', operator: 'lt', value: 40 }],
        });

        expect(manager.evaluateEligibility(profile, campaign)).toBe(true);
      });

      it('should evaluate gte and lte operators correctly', () => {
        const profile = createSampleClientProfile({
          demographics: { age: 35, region: 'Madrid', income: 50000 },
        });

        const campaignGte = createSampleCampaign({
          segmentCriteria: {},
          eligibilityRules: [{ field: 'demographics.age', operator: 'gte', value: 35 }],
        });
        expect(manager.evaluateEligibility(profile, campaignGte)).toBe(true);

        const campaignLte = createSampleCampaign({
          segmentCriteria: {},
          eligibilityRules: [{ field: 'demographics.age', operator: 'lte', value: 35 }],
        });
        expect(manager.evaluateEligibility(profile, campaignLte)).toBe(true);
      });

      it('should evaluate in operator correctly', () => {
        const profile = createSampleClientProfile();
        const campaign = createSampleCampaign({
          segmentCriteria: {},
          eligibilityRules: [{ field: 'demographics.region', operator: 'in', value: ['Madrid', 'Barcelona', 'Sevilla'] }],
        });

        expect(manager.evaluateEligibility(profile, campaign)).toBe(true);
      });

      it('should evaluate not_in operator correctly', () => {
        const profile = createSampleClientProfile();
        const campaign = createSampleCampaign({
          segmentCriteria: {},
          eligibilityRules: [{ field: 'demographics.region', operator: 'not_in', value: ['Valencia', 'Bilbao'] }],
        });

        expect(manager.evaluateEligibility(profile, campaign)).toBe(true);
      });

      it('should evaluate contains operator correctly', () => {
        const profile = createSampleClientProfile({
          products: { activeProducts: ['savings_account', 'debit_card', 'credit_card'] },
        });
        const campaign = createSampleCampaign({
          segmentCriteria: {},
          eligibilityRules: [{ field: 'products.activeProducts', operator: 'contains', value: 'credit_card' }],
        });

        expect(manager.evaluateEligibility(profile, campaign)).toBe(true);
      });

      it('should fail when field does not exist in profile', () => {
        const profile = createSampleClientProfile();
        const campaign = createSampleCampaign({
          segmentCriteria: {},
          eligibilityRules: [{ field: 'demographics.nonExistent', operator: 'eq', value: 'something' }],
        });

        expect(manager.evaluateEligibility(profile, campaign)).toBe(false);
      });

      it('should resolve fields without dot notation from all categories', () => {
        const profile = createSampleClientProfile();
        const campaign = createSampleCampaign({
          segmentCriteria: {},
          eligibilityRules: [{ field: 'age', operator: 'gte', value: 30 }],
        });

        expect(manager.evaluateEligibility(profile, campaign)).toBe(true);
      });

      it('should require ALL rules to pass', () => {
        const profile = createSampleClientProfile();
        const campaign = createSampleCampaign({
          segmentCriteria: {},
          eligibilityRules: [
            { field: 'demographics.age', operator: 'gte', value: 25 }, // passes
            { field: 'demographics.age', operator: 'lt', value: 30 }, // fails (age is 35)
          ],
        });

        expect(manager.evaluateEligibility(profile, campaign)).toBe(false);
      });
    });
  });
});
