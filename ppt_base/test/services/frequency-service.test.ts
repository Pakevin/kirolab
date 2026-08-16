import { DynamoFrequencyService } from '../../src/services/frequency-service';
import { FrequencyRule } from '../../lib/types/frequency';

/**
 * Unit tests for DynamoFrequencyService.
 *
 * Uses a manual mock of DynamoDBDocumentClient to validate
 * service logic without aws-sdk-client-mock dependency.
 */

function createMockDocClient() {
  const sentCommands: Array<{ constructor: string; input: any }> = [];
  let queryResponses: any[] = [];
  let scanResponses: any[] = [];

  const mock = {
    send: jest.fn(async (command: any) => {
      const commandName = command.constructor.name;
      sentCommands.push({ constructor: commandName, input: command.input });

      if (commandName === 'PutCommand') {
        return {};
      }
      if (commandName === 'UpdateCommand') {
        return {};
      }
      if (commandName === 'QueryCommand') {
        const response = queryResponses.shift() ?? { Items: [], LastEvaluatedKey: undefined };
        return response;
      }
      if (commandName === 'ScanCommand') {
        const response = scanResponses.shift() ?? { Items: [], LastEvaluatedKey: undefined };
        return response;
      }
      return {};
    }),
    sentCommands,
    setQueryResponses(responses: any[]) {
      queryResponses = [...responses];
    },
    setScanResponses(responses: any[]) {
      scanResponses = [...responses];
    },
  };

  return mock;
}

describe('DynamoFrequencyService', () => {
  const COUNTERS_TABLE = 'FrequencyCounters';
  const RULES_TABLE = 'FrequencyRules';
  let service: DynamoFrequencyService;
  let mockDocClient: ReturnType<typeof createMockDocClient>;

  beforeEach(() => {
    mockDocClient = createMockDocClient();
    service = new DynamoFrequencyService(COUNTERS_TABLE, RULES_TABLE, mockDocClient as any);
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2024-06-15T10:30:00Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('checkLimits', () => {
    const baseRule: FrequencyRule = {
      ruleId: 'rule-credit-1',
      campaignCategory: 'credit',
      maxPerDay: 3,
      maxPerWeek: 10,
      maxPerMonth: 25,
      minIntervalMinutes: 30,
      isActive: true,
      updatedAt: '2024-06-01T00:00:00Z',
    };

    it('should allow when no rules exist', async () => {
      // Scan returns no rules
      mockDocClient.setScanResponses([{ Items: [], LastEvaluatedKey: undefined }]);

      const result = await service.checkLimits('client-1', 'credit');

      expect(result.isAllowed).toBe(true);
      expect(result.remainingDaily).toBe(Infinity);
      expect(result.remainingWeekly).toBe(Infinity);
      expect(result.remainingMonthly).toBe(Infinity);
    });

    it('should allow when counters are below limits', async () => {
      // Scan returns a rule
      mockDocClient.setScanResponses([{ Items: [baseRule], LastEvaluatedKey: undefined }]);
      // Query returns low counters
      mockDocClient.setQueryResponses([{
        Items: [
          { clientId: 'client-1', counterKey: 'credit#daily', count: 1, lastOfferTimestamp: '2024-06-15T09:00:00Z', periodStart: '2024-06-15T00:00:00Z', ttl: 1718496000 },
          { clientId: 'client-1', counterKey: 'credit#weekly', count: 3, lastOfferTimestamp: '2024-06-15T09:00:00Z', periodStart: '2024-06-09T00:00:00Z', ttl: 1718928000 },
          { clientId: 'client-1', counterKey: 'credit#monthly', count: 10, lastOfferTimestamp: '2024-06-15T09:00:00Z', periodStart: '2024-06-01T00:00:00Z', ttl: 1719792000 },
        ],
        LastEvaluatedKey: undefined,
      }]);

      const result = await service.checkLimits('client-1', 'credit');

      expect(result.isAllowed).toBe(true);
      expect(result.remainingDaily).toBe(2);   // 3 - 1
      expect(result.remainingWeekly).toBe(7);  // 10 - 3
      expect(result.remainingMonthly).toBe(15); // 25 - 10
    });

    it('should deny when daily limit is reached', async () => {
      mockDocClient.setScanResponses([{ Items: [baseRule], LastEvaluatedKey: undefined }]);
      mockDocClient.setQueryResponses([{
        Items: [
          { clientId: 'client-1', counterKey: 'credit#daily', count: 3, lastOfferTimestamp: '2024-06-15T09:00:00Z', periodStart: '2024-06-15T00:00:00Z', ttl: 1718496000 },
          { clientId: 'client-1', counterKey: 'credit#weekly', count: 5, lastOfferTimestamp: '2024-06-15T09:00:00Z', periodStart: '2024-06-09T00:00:00Z', ttl: 1718928000 },
          { clientId: 'client-1', counterKey: 'credit#monthly', count: 10, lastOfferTimestamp: '2024-06-15T09:00:00Z', periodStart: '2024-06-01T00:00:00Z', ttl: 1719792000 },
        ],
        LastEvaluatedKey: undefined,
      }]);

      const result = await service.checkLimits('client-1', 'credit');

      expect(result.isAllowed).toBe(false);
      expect(result.reason).toBe('daily_limit');
      expect(result.remainingDaily).toBe(0);
    });

    it('should deny when weekly limit is reached', async () => {
      mockDocClient.setScanResponses([{ Items: [baseRule], LastEvaluatedKey: undefined }]);
      mockDocClient.setQueryResponses([{
        Items: [
          { clientId: 'client-1', counterKey: 'credit#daily', count: 2, lastOfferTimestamp: '2024-06-15T09:00:00Z', periodStart: '2024-06-15T00:00:00Z', ttl: 1718496000 },
          { clientId: 'client-1', counterKey: 'credit#weekly', count: 10, lastOfferTimestamp: '2024-06-15T09:00:00Z', periodStart: '2024-06-09T00:00:00Z', ttl: 1718928000 },
          { clientId: 'client-1', counterKey: 'credit#monthly', count: 15, lastOfferTimestamp: '2024-06-15T09:00:00Z', periodStart: '2024-06-01T00:00:00Z', ttl: 1719792000 },
        ],
        LastEvaluatedKey: undefined,
      }]);

      const result = await service.checkLimits('client-1', 'credit');

      expect(result.isAllowed).toBe(false);
      expect(result.reason).toBe('weekly_limit');
      expect(result.remainingWeekly).toBe(0);
    });

    it('should deny when monthly limit is reached', async () => {
      mockDocClient.setScanResponses([{ Items: [baseRule], LastEvaluatedKey: undefined }]);
      mockDocClient.setQueryResponses([{
        Items: [
          { clientId: 'client-1', counterKey: 'credit#daily', count: 1, lastOfferTimestamp: '2024-06-15T09:00:00Z', periodStart: '2024-06-15T00:00:00Z', ttl: 1718496000 },
          { clientId: 'client-1', counterKey: 'credit#weekly', count: 5, lastOfferTimestamp: '2024-06-15T09:00:00Z', periodStart: '2024-06-09T00:00:00Z', ttl: 1718928000 },
          { clientId: 'client-1', counterKey: 'credit#monthly', count: 25, lastOfferTimestamp: '2024-06-15T09:00:00Z', periodStart: '2024-06-01T00:00:00Z', ttl: 1719792000 },
        ],
        LastEvaluatedKey: undefined,
      }]);

      const result = await service.checkLimits('client-1', 'credit');

      expect(result.isAllowed).toBe(false);
      expect(result.reason).toBe('monthly_limit');
      expect(result.remainingMonthly).toBe(0);
    });

    it('should deny when minimum interval has not elapsed', async () => {
      // Last offer was 15 minutes ago, minimum interval is 30 minutes
      mockDocClient.setScanResponses([{ Items: [baseRule], LastEvaluatedKey: undefined }]);
      mockDocClient.setQueryResponses([{
        Items: [
          { clientId: 'client-1', counterKey: 'credit#daily', count: 1, lastOfferTimestamp: '2024-06-15T10:15:00Z', periodStart: '2024-06-15T00:00:00Z', ttl: 1718496000 },
          { clientId: 'client-1', counterKey: 'credit#weekly', count: 3, lastOfferTimestamp: '2024-06-15T10:15:00Z', periodStart: '2024-06-09T00:00:00Z', ttl: 1718928000 },
          { clientId: 'client-1', counterKey: 'credit#monthly', count: 10, lastOfferTimestamp: '2024-06-15T10:15:00Z', periodStart: '2024-06-01T00:00:00Z', ttl: 1719792000 },
        ],
        LastEvaluatedKey: undefined,
      }]);

      const result = await service.checkLimits('client-1', 'credit');

      expect(result.isAllowed).toBe(false);
      expect(result.reason).toBe('min_interval');
    });

    it('should allow when minimum interval has elapsed', async () => {
      // Last offer was 45 minutes ago (09:45), minimum interval is 30 minutes
      mockDocClient.setScanResponses([{ Items: [baseRule], LastEvaluatedKey: undefined }]);
      mockDocClient.setQueryResponses([{
        Items: [
          { clientId: 'client-1', counterKey: 'credit#daily', count: 1, lastOfferTimestamp: '2024-06-15T09:45:00Z', periodStart: '2024-06-15T00:00:00Z', ttl: 1718496000 },
          { clientId: 'client-1', counterKey: 'credit#weekly', count: 3, lastOfferTimestamp: '2024-06-15T09:45:00Z', periodStart: '2024-06-09T00:00:00Z', ttl: 1718928000 },
          { clientId: 'client-1', counterKey: 'credit#monthly', count: 10, lastOfferTimestamp: '2024-06-15T09:45:00Z', periodStart: '2024-06-01T00:00:00Z', ttl: 1719792000 },
        ],
        LastEvaluatedKey: undefined,
      }]);

      const result = await service.checkLimits('client-1', 'credit');

      expect(result.isAllowed).toBe(true);
    });

    it('should allow first offer when no counters exist', async () => {
      mockDocClient.setScanResponses([{ Items: [baseRule], LastEvaluatedKey: undefined }]);
      mockDocClient.setQueryResponses([{ Items: [], LastEvaluatedKey: undefined }]);

      const result = await service.checkLimits('client-1', 'credit');

      expect(result.isAllowed).toBe(true);
      expect(result.remainingDaily).toBe(3);
      expect(result.remainingWeekly).toBe(10);
      expect(result.remainingMonthly).toBe(25);
    });

    it('should apply the most restrictive rule when multiple rules exist', async () => {
      const stricterRule: FrequencyRule = {
        ruleId: 'rule-all-1',
        campaignCategory: 'all',
        maxPerDay: 2,
        maxPerWeek: 5,
        maxPerMonth: 15,
        minIntervalMinutes: 60,
        isActive: true,
        updatedAt: '2024-06-01T00:00:00Z',
      };

      mockDocClient.setScanResponses([{
        Items: [baseRule, stricterRule],
        LastEvaluatedKey: undefined,
      }]);
      mockDocClient.setQueryResponses([{
        Items: [
          { clientId: 'client-1', counterKey: 'credit#daily', count: 2, lastOfferTimestamp: '2024-06-15T08:00:00Z', periodStart: '2024-06-15T00:00:00Z', ttl: 1718496000 },
          { clientId: 'client-1', counterKey: 'credit#weekly', count: 4, lastOfferTimestamp: '2024-06-15T08:00:00Z', periodStart: '2024-06-09T00:00:00Z', ttl: 1718928000 },
          { clientId: 'client-1', counterKey: 'credit#monthly', count: 10, lastOfferTimestamp: '2024-06-15T08:00:00Z', periodStart: '2024-06-01T00:00:00Z', ttl: 1719792000 },
        ],
        LastEvaluatedKey: undefined,
      }]);

      const result = await service.checkLimits('client-1', 'credit');

      // maxPerDay is min(3, 2) = 2 from 'all' rule, daily count is 2 → denied
      expect(result.isAllowed).toBe(false);
      expect(result.reason).toBe('daily_limit');
    });

    it('should ignore inactive rules', async () => {
      const inactiveRule: FrequencyRule = {
        ...baseRule,
        ruleId: 'rule-inactive',
        maxPerDay: 0, // would deny everything if active
        isActive: false,
      };

      mockDocClient.setScanResponses([{ Items: [inactiveRule], LastEvaluatedKey: undefined }]);

      const result = await service.checkLimits('client-1', 'credit');

      // No active rules → allow
      expect(result.isAllowed).toBe(true);
    });
  });

  describe('incrementCounter', () => {
    it('should send UpdateCommands for all three periods', async () => {
      await service.incrementCounter('client-1', 'credit');

      const updateCommands = mockDocClient.sentCommands.filter(
        (c) => c.constructor === 'UpdateCommand',
      );

      expect(updateCommands).toHaveLength(3);

      const counterKeys = updateCommands.map((c) => c.input.Key.counterKey);
      expect(counterKeys).toContain('credit#daily');
      expect(counterKeys).toContain('credit#weekly');
      expect(counterKeys).toContain('credit#monthly');
    });

    it('should use atomic ADD expression for count increment', async () => {
      await service.incrementCounter('client-1', 'credit');

      const updateCommands = mockDocClient.sentCommands.filter(
        (c) => c.constructor === 'UpdateCommand',
      );

      for (const cmd of updateCommands) {
        expect(cmd.input.UpdateExpression).toContain('ADD #count :inc');
        expect(cmd.input.ExpressionAttributeValues[':inc']).toBe(1);
      }
    });

    it('should set TTL for daily counter to end of current UTC day', async () => {
      await service.incrementCounter('client-1', 'credit');

      const dailyCmd = mockDocClient.sentCommands.find(
        (c) => c.constructor === 'UpdateCommand' && c.input.Key.counterKey === 'credit#daily',
      );

      // 2024-06-16T00:00:00Z in epoch seconds
      const expectedTtl = Math.floor(new Date('2024-06-16T00:00:00Z').getTime() / 1000);
      expect(dailyCmd!.input.ExpressionAttributeValues[':ttl']).toBe(expectedTtl);
    });

    it('should set TTL for weekly counter to end of current UTC week', async () => {
      await service.incrementCounter('client-1', 'credit');

      const weeklyCmd = mockDocClient.sentCommands.find(
        (c) => c.constructor === 'UpdateCommand' && c.input.Key.counterKey === 'credit#weekly',
      );

      // 2024-06-15 is Saturday (day 6). End of week = next Sunday = 2024-06-16T00:00:00Z
      // dayOfWeek = 6 (Saturday), daysUntilEndOfWeek = 7 - 6 = 1
      const expectedTtl = Math.floor(new Date('2024-06-16T00:00:00Z').getTime() / 1000);
      expect(weeklyCmd!.input.ExpressionAttributeValues[':ttl']).toBe(expectedTtl);
    });

    it('should set TTL for monthly counter to start of next month', async () => {
      await service.incrementCounter('client-1', 'credit');

      const monthlyCmd = mockDocClient.sentCommands.find(
        (c) => c.constructor === 'UpdateCommand' && c.input.Key.counterKey === 'credit#monthly',
      );

      // 2024-07-01T00:00:00Z in epoch seconds
      const expectedTtl = Math.floor(new Date('2024-07-01T00:00:00Z').getTime() / 1000);
      expect(monthlyCmd!.input.ExpressionAttributeValues[':ttl']).toBe(expectedTtl);
    });

    it('should set lastOfferTimestamp on all counters', async () => {
      await service.incrementCounter('client-1', 'credit');

      const updateCommands = mockDocClient.sentCommands.filter(
        (c) => c.constructor === 'UpdateCommand',
      );

      for (const cmd of updateCommands) {
        expect(cmd.input.ExpressionAttributeValues[':ts']).toBe('2024-06-15T10:30:00.000Z');
      }
    });

    it('should use the correct table name', async () => {
      await service.incrementCounter('client-1', 'insurance');

      const updateCommands = mockDocClient.sentCommands.filter(
        (c) => c.constructor === 'UpdateCommand',
      );

      for (const cmd of updateCommands) {
        expect(cmd.input.TableName).toBe(COUNTERS_TABLE);
      }
    });

    it('should set the correct clientId as partition key', async () => {
      await service.incrementCounter('client-xyz', 'credit');

      const updateCommands = mockDocClient.sentCommands.filter(
        (c) => c.constructor === 'UpdateCommand',
      );

      for (const cmd of updateCommands) {
        expect(cmd.input.Key.clientId).toBe('client-xyz');
      }
    });
  });

  describe('getRules', () => {
    it('should return all rules when no category filter is provided', async () => {
      const rules: FrequencyRule[] = [
        { ruleId: 'r1', campaignCategory: 'credit', maxPerDay: 3, maxPerWeek: 10, maxPerMonth: 25, minIntervalMinutes: 30, isActive: true, updatedAt: '2024-06-01T00:00:00Z' },
        { ruleId: 'r2', campaignCategory: 'insurance', maxPerDay: 2, maxPerWeek: 7, maxPerMonth: 20, minIntervalMinutes: 60, isActive: true, updatedAt: '2024-06-01T00:00:00Z' },
      ];

      mockDocClient.setScanResponses([{ Items: rules, LastEvaluatedKey: undefined }]);

      const result = await service.getRules();

      expect(result).toHaveLength(2);
      expect(result[0].ruleId).toBe('r1');
      expect(result[1].ruleId).toBe('r2');
    });

    it('should filter rules by category when provided', async () => {
      const rules: FrequencyRule[] = [
        { ruleId: 'r1', campaignCategory: 'credit', maxPerDay: 3, maxPerWeek: 10, maxPerMonth: 25, minIntervalMinutes: 30, isActive: true, updatedAt: '2024-06-01T00:00:00Z' },
        { ruleId: 'r2', campaignCategory: 'insurance', maxPerDay: 2, maxPerWeek: 7, maxPerMonth: 20, minIntervalMinutes: 60, isActive: true, updatedAt: '2024-06-01T00:00:00Z' },
        { ruleId: 'r3', campaignCategory: 'all', maxPerDay: 5, maxPerWeek: 15, maxPerMonth: 40, minIntervalMinutes: 10, isActive: true, updatedAt: '2024-06-01T00:00:00Z' },
      ];

      mockDocClient.setScanResponses([{ Items: rules, LastEvaluatedKey: undefined }]);

      const result = await service.getRules('credit');

      expect(result).toHaveLength(2);
      expect(result.map(r => r.ruleId)).toEqual(['r1', 'r3']);
    });

    it('should handle paginated scan results', async () => {
      const rule1: FrequencyRule = { ruleId: 'r1', campaignCategory: 'credit', maxPerDay: 3, maxPerWeek: 10, maxPerMonth: 25, minIntervalMinutes: 30, isActive: true, updatedAt: '2024-06-01T00:00:00Z' };
      const rule2: FrequencyRule = { ruleId: 'r2', campaignCategory: 'insurance', maxPerDay: 2, maxPerWeek: 7, maxPerMonth: 20, minIntervalMinutes: 60, isActive: true, updatedAt: '2024-06-01T00:00:00Z' };

      mockDocClient.setScanResponses([
        { Items: [rule1], LastEvaluatedKey: { ruleId: 'r1' } },
        { Items: [rule2], LastEvaluatedKey: undefined },
      ]);

      const result = await service.getRules();

      expect(result).toHaveLength(2);
    });

    it('should return empty array when no rules exist', async () => {
      mockDocClient.setScanResponses([{ Items: [], LastEvaluatedKey: undefined }]);

      const result = await service.getRules();

      expect(result).toHaveLength(0);
    });
  });

  describe('updateRule', () => {
    it('should put the rule in the rules table', async () => {
      const rule: FrequencyRule = {
        ruleId: 'rule-new',
        campaignCategory: 'investments',
        maxPerDay: 2,
        maxPerWeek: 8,
        maxPerMonth: 20,
        minIntervalMinutes: 45,
        isActive: true,
        updatedAt: '',
      };

      await service.updateRule(rule);

      const putCmd = mockDocClient.sentCommands.find(c => c.constructor === 'PutCommand');
      expect(putCmd).toBeDefined();
      expect(putCmd!.input.TableName).toBe(RULES_TABLE);
      expect(putCmd!.input.Item.ruleId).toBe('rule-new');
      expect(putCmd!.input.Item.campaignCategory).toBe('investments');
      expect(putCmd!.input.Item.maxPerDay).toBe(2);
    });

    it('should set updatedAt to current timestamp', async () => {
      const rule: FrequencyRule = {
        ruleId: 'rule-new',
        campaignCategory: 'credit',
        maxPerDay: 3,
        maxPerWeek: 10,
        maxPerMonth: 25,
        minIntervalMinutes: 30,
        isActive: true,
        updatedAt: '2024-01-01T00:00:00Z',
      };

      await service.updateRule(rule);

      const putCmd = mockDocClient.sentCommands.find(c => c.constructor === 'PutCommand');
      expect(putCmd!.input.Item.updatedAt).toBe('2024-06-15T10:30:00.000Z');
    });

    it('should preserve all rule fields', async () => {
      const rule: FrequencyRule = {
        ruleId: 'rule-full',
        campaignCategory: 'all',
        maxPerDay: 5,
        maxPerWeek: 15,
        maxPerMonth: 40,
        minIntervalMinutes: 10,
        isActive: false,
        updatedAt: '',
      };

      await service.updateRule(rule);

      const putCmd = mockDocClient.sentCommands.find(c => c.constructor === 'PutCommand');
      expect(putCmd!.input.Item.maxPerWeek).toBe(15);
      expect(putCmd!.input.Item.maxPerMonth).toBe(40);
      expect(putCmd!.input.Item.minIntervalMinutes).toBe(10);
      expect(putCmd!.input.Item.isActive).toBe(false);
    });
  });
});
