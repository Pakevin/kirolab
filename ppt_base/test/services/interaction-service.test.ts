import { DynamoInteractionService } from '../../src/services/interaction-service';
import { InteractionEvent } from '../../lib/types';

/**
 * Unit tests for DynamoInteractionService.
 *
 * Uses a manual mock of DynamoDBDocumentClient to validate
 * service logic without aws-sdk-client-mock dependency.
 */

// Simple mock that captures sent commands
function createMockDocClient() {
  const sentCommands: Array<{ constructor: string; input: any }> = [];
  let queryResponses: any[] = [];

  const mock = {
    send: jest.fn(async (command: any) => {
      const commandName = command.constructor.name;
      sentCommands.push({ constructor: commandName, input: command.input });

      if (commandName === 'PutCommand') {
        return {};
      }
      if (commandName === 'QueryCommand') {
        const response = queryResponses.shift() ?? { Items: [], LastEvaluatedKey: undefined };
        return response;
      }
      return {};
    }),
    sentCommands,
    setQueryResponses(responses: any[]) {
      queryResponses = [...responses];
    },
  };

  return mock;
}

describe('DynamoInteractionService', () => {
  const TABLE_NAME = 'InteractionsTable';
  let service: DynamoInteractionService;
  let mockDocClient: ReturnType<typeof createMockDocClient>;

  beforeEach(() => {
    mockDocClient = createMockDocClient();
    service = new DynamoInteractionService(TABLE_NAME, mockDocClient as any);
  });

  describe('recordInteraction', () => {
    it('should store an interaction event with correct attributes', async () => {
      const event: InteractionEvent = {
        interactionId: 'int-001',
        decisionId: 'dec-001',
        clientId: 'client-123',
        campaignId: 'camp-456',
        actionType: 'impression',
        timestamp: '2024-06-15T10:30:00Z',
        channel: 'mobile_app',
      };

      await service.recordInteraction(event);

      expect(mockDocClient.sentCommands).toHaveLength(1);
      const cmd = mockDocClient.sentCommands[0];
      expect(cmd.constructor).toBe('PutCommand');
      expect(cmd.input.TableName).toBe(TABLE_NAME);
      expect(cmd.input.Item).toEqual({
        interactionId: 'int-001',
        'clientId-timestamp': 'client-123#2024-06-15T10:30:00Z',
        clientId: 'client-123',
        campaignId: 'camp-456',
        actionType: 'impression',
        timestamp: '2024-06-15T10:30:00Z',
        decisionId: 'dec-001',
        channel: 'mobile_app',
        metadata: undefined,
      });
    });

    it('should store metadata when provided', async () => {
      const event: InteractionEvent = {
        interactionId: 'int-002',
        decisionId: 'dec-002',
        clientId: 'client-789',
        campaignId: 'camp-101',
        actionType: 'click',
        timestamp: '2024-06-15T11:00:00Z',
        channel: 'web',
        metadata: { buttonPosition: 'top-banner' },
      };

      await service.recordInteraction(event);

      const cmd = mockDocClient.sentCommands[0];
      expect(cmd.input.Item.metadata).toEqual({ buttonPosition: 'top-banner' });
    });

    it('should record all action types correctly', async () => {
      const actionTypes: Array<InteractionEvent['actionType']> = ['impression', 'click', 'conversion', 'dismiss'];

      for (const actionType of actionTypes) {
        const event: InteractionEvent = {
          interactionId: `int-${actionType}`,
          decisionId: 'dec-001',
          clientId: 'client-123',
          campaignId: 'camp-456',
          actionType,
          timestamp: '2024-06-15T10:30:00Z',
          channel: 'web',
        };
        await service.recordInteraction(event);
      }

      expect(mockDocClient.sentCommands).toHaveLength(4);
      expect(mockDocClient.sentCommands[0].input.Item.actionType).toBe('impression');
      expect(mockDocClient.sentCommands[1].input.Item.actionType).toBe('click');
      expect(mockDocClient.sentCommands[2].input.Item.actionType).toBe('conversion');
      expect(mockDocClient.sentCommands[3].input.Item.actionType).toBe('dismiss');
    });
  });

  describe('getCampaignMetrics', () => {
    it('should aggregate metrics correctly from interaction events', async () => {
      mockDocClient.setQueryResponses([
        {
          Items: [
            { actionType: 'impression', campaignId: 'camp-1', timestamp: '2024-06-15T09:00:00Z' },
            { actionType: 'impression', campaignId: 'camp-1', timestamp: '2024-06-15T09:01:00Z' },
            { actionType: 'impression', campaignId: 'camp-1', timestamp: '2024-06-15T09:02:00Z' },
            { actionType: 'click', campaignId: 'camp-1', timestamp: '2024-06-15T09:03:00Z' },
            { actionType: 'conversion', campaignId: 'camp-1', timestamp: '2024-06-15T09:04:00Z' },
            { actionType: 'dismiss', campaignId: 'camp-1', timestamp: '2024-06-15T09:05:00Z' },
          ],
          LastEvaluatedKey: undefined,
        },
      ]);

      const metrics = await service.getCampaignMetrics('camp-1', '2024-06-15T00:00:00Z', '2024-06-15T23:59:59Z');

      expect(metrics).toEqual({
        campaignId: 'camp-1',
        impressions: 3,
        clicks: 1,
        conversions: 1,
        conversionRate: 1 / 3,
      });
    });

    it('should return zero metrics when no interactions exist', async () => {
      mockDocClient.setQueryResponses([
        { Items: [], LastEvaluatedKey: undefined },
      ]);

      const metrics = await service.getCampaignMetrics('camp-empty', '2024-01-01T00:00:00Z', '2024-12-31T23:59:59Z');

      expect(metrics).toEqual({
        campaignId: 'camp-empty',
        impressions: 0,
        clicks: 0,
        conversions: 0,
        conversionRate: 0,
      });
    });

    it('should return conversion rate of 0 when there are no impressions', async () => {
      mockDocClient.setQueryResponses([
        {
          Items: [
            { actionType: 'click', campaignId: 'camp-2', timestamp: '2024-06-15T09:00:00Z' },
          ],
          LastEvaluatedKey: undefined,
        },
      ]);

      const metrics = await service.getCampaignMetrics('camp-2', '2024-06-15T00:00:00Z', '2024-06-15T23:59:59Z');

      expect(metrics.conversionRate).toBe(0);
      expect(metrics.clicks).toBe(1);
      expect(metrics.impressions).toBe(0);
    });

    it('should handle paginated query results', async () => {
      mockDocClient.setQueryResponses([
        {
          Items: [
            { actionType: 'impression', campaignId: 'camp-3', timestamp: '2024-06-15T09:00:00Z' },
            { actionType: 'impression', campaignId: 'camp-3', timestamp: '2024-06-15T09:01:00Z' },
          ],
          LastEvaluatedKey: { interactionId: 'last-key' },
        },
        {
          Items: [
            { actionType: 'click', campaignId: 'camp-3', timestamp: '2024-06-15T09:02:00Z' },
            { actionType: 'conversion', campaignId: 'camp-3', timestamp: '2024-06-15T09:03:00Z' },
          ],
          LastEvaluatedKey: undefined,
        },
      ]);

      const metrics = await service.getCampaignMetrics('camp-3', '2024-06-15T00:00:00Z', '2024-06-15T23:59:59Z');

      expect(metrics.impressions).toBe(2);
      expect(metrics.clicks).toBe(1);
      expect(metrics.conversions).toBe(1);
      expect(metrics.conversionRate).toBe(1 / 2);
    });

    it('should use the campaignId-timestamp-index GSI', async () => {
      mockDocClient.setQueryResponses([
        { Items: [], LastEvaluatedKey: undefined },
      ]);

      await service.getCampaignMetrics('camp-x', '2024-01-01T00:00:00Z', '2024-12-31T23:59:59Z');

      const queryCmd = mockDocClient.sentCommands.find(c => c.constructor === 'QueryCommand');
      expect(queryCmd).toBeDefined();
      expect(queryCmd!.input.IndexName).toBe('campaignId-timestamp-index');
    });

    it('should query with correct key condition expression', async () => {
      mockDocClient.setQueryResponses([
        { Items: [], LastEvaluatedKey: undefined },
      ]);

      await service.getCampaignMetrics('camp-x', '2024-01-01T00:00:00Z', '2024-12-31T23:59:59Z');

      const queryCmd = mockDocClient.sentCommands.find(c => c.constructor === 'QueryCommand');
      expect(queryCmd!.input.ExpressionAttributeValues[':campaignId']).toBe('camp-x');
      expect(queryCmd!.input.ExpressionAttributeValues[':startDate']).toBe('2024-01-01T00:00:00Z');
      expect(queryCmd!.input.ExpressionAttributeValues[':endDate']).toBe('2024-12-31T23:59:59Z');
    });
  });
});
