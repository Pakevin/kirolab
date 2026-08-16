import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import { InteractionEvent } from '../../lib/types';

/**
 * Aggregated metrics for a campaign within a given period.
 */
export interface CampaignMetrics {
  campaignId: string;
  impressions: number;
  clicks: number;
  conversions: number;
  conversionRate: number;
}

/**
 * Interface for the Interaction Service as defined in the design document.
 */
export interface InteractionService {
  recordInteraction(event: InteractionEvent): Promise<void>;
  getCampaignMetrics(campaignId: string, startDate: string, endDate: string): Promise<CampaignMetrics>;
}

/**
 * GSI name used to query interactions by campaignId and timestamp.
 */
const CAMPAIGN_TIMESTAMP_GSI = 'campaignId-timestamp-index';

/**
 * DynamoDB-backed Interaction Service.
 *
 * Records client interaction events (impression, click, conversion, dismiss)
 * and provides aggregated campaign metrics for a given period.
 *
 * Designed for use inside Lambda handlers in the decision engine
 * and metrics calculation flows.
 *
 * Requirement 6.1: Record interaction events with timestamp, clientId, campaignId, actionType.
 * Requirement 6.2: Consolidate interactions and calculate conversion metrics.
 * Requirement 6.3: Provide impressions, clicks, conversions, conversion_rate per campaign per period.
 * Requirement 6.4: Feed interactions to retraining pipeline.
 */
export class DynamoInteractionService implements InteractionService {
  private readonly docClient: DynamoDBDocumentClient;
  private readonly tableName: string;

  constructor(tableName: string, docClient?: DynamoDBDocumentClient) {
    this.tableName = tableName;

    if (docClient) {
      this.docClient = docClient;
    } else {
      const ddbClient = new DynamoDBClient({});
      this.docClient = DynamoDBDocumentClient.from(ddbClient, {
        marshallOptions: { removeUndefinedValues: true },
      });
    }
  }

  /**
   * Record a single interaction event to the Interactions table.
   *
   * Stores the event with all required fields: interactionId (PK),
   * clientId-timestamp (SK), plus campaignId, actionType, decisionId,
   * channel, and optional metadata.
   *
   * Requirement 6.1: Record interaction with timestamp, clientId, campaignId, actionType.
   */
  async recordInteraction(event: InteractionEvent): Promise<void> {
    const sortKey = `${event.clientId}#${event.timestamp}`;

    await this.docClient.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          interactionId: event.interactionId,
          'clientId-timestamp': sortKey,
          clientId: event.clientId,
          campaignId: event.campaignId,
          actionType: event.actionType,
          timestamp: event.timestamp,
          decisionId: event.decisionId,
          channel: event.channel,
          metadata: event.metadata,
        },
      }),
    );
  }

  /**
   * Retrieve aggregated campaign metrics for a specified date range.
   *
   * Queries the campaignId-timestamp GSI to fetch all interaction events
   * for the given campaign within [startDate, endDate], then aggregates
   * counts by actionType.
   *
   * Requirement 6.3: Provide impressions, clicks, conversions, conversion_rate.
   */
  async getCampaignMetrics(
    campaignId: string,
    startDate: string,
    endDate: string,
  ): Promise<CampaignMetrics> {
    const items = await this.queryAllInteractions(campaignId, startDate, endDate);

    let impressions = 0;
    let clicks = 0;
    let conversions = 0;

    for (const item of items) {
      switch (item.actionType) {
        case 'impression':
          impressions++;
          break;
        case 'click':
          clicks++;
          break;
        case 'conversion':
          conversions++;
          break;
        // 'dismiss' is tracked but not included in core metrics
      }
    }

    const conversionRate = impressions > 0 ? conversions / impressions : 0;

    return {
      campaignId,
      impressions,
      clicks,
      conversions,
      conversionRate,
    };
  }

  /**
   * Query all interaction events for a campaign in a date range using pagination.
   *
   * Uses the campaignId-timestamp GSI with a key condition on timestamp
   * between startDate and endDate. Handles pagination via LastEvaluatedKey.
   */
  private async queryAllInteractions(
    campaignId: string,
    startDate: string,
    endDate: string,
  ): Promise<Array<Record<string, unknown>>> {
    const items: Array<Record<string, unknown>> = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;

    do {
      const response = await this.docClient.send(
        new QueryCommand({
          TableName: this.tableName,
          IndexName: CAMPAIGN_TIMESTAMP_GSI,
          KeyConditionExpression:
            'campaignId = :campaignId AND #ts BETWEEN :startDate AND :endDate',
          ExpressionAttributeNames: {
            '#ts': 'timestamp',
          },
          ExpressionAttributeValues: {
            ':campaignId': campaignId,
            ':startDate': startDate,
            ':endDate': endDate,
          },
          ExclusiveStartKey: exclusiveStartKey,
        }),
      );

      if (response.Items) {
        items.push(...response.Items);
      }

      exclusiveStartKey = response.LastEvaluatedKey;
    } while (exclusiveStartKey);

    return items;
  }
}
