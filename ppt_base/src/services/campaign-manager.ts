import {
  DynamoDBDocumentClient,
  PutCommand,
  GetCommand,
  UpdateCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  CampaignConfig,
  SegmentCriteria,
  EligibilityRule,
  ClientProfile,
  FeatureValue,
} from '../../lib/types';

/**
 * Input for creating a new campaign (campaignId and timestamps are auto-generated).
 */
export type CreateCampaignInput = Omit<CampaignConfig, 'campaignId' | 'status' | 'createdAt' | 'updatedAt'>;

/**
 * Allowed fields for updating a campaign.
 */
export type UpdateCampaignInput = Partial<
  Pick<CampaignConfig, 'name' | 'category' | 'segmentCriteria' | 'eligibilityRules' | 'priority' | 'startDate' | 'endDate' | 'offerContent' | 'minScoreThreshold'>
>;

/**
 * Interface for the Campaign Manager service.
 */
export interface CampaignManager {
  createCampaign(config: CreateCampaignInput): Promise<CampaignConfig>;
  getCampaign(campaignId: string): Promise<CampaignConfig | null>;
  updateCampaign(campaignId: string, updates: UpdateCampaignInput): Promise<CampaignConfig>;
  activateCampaign(campaignId: string): Promise<CampaignConfig>;
  pauseCampaign(campaignId: string): Promise<CampaignConfig>;
  completeCampaign(campaignId: string): Promise<CampaignConfig>;
  getActiveCampaigns(): Promise<CampaignConfig[]>;
  evaluateEligibility(clientProfile: ClientProfile, campaign: CampaignConfig): boolean;
}

/**
 * DynamoDB-backed Campaign Manager service.
 *
 * Implements CRUD operations and lifecycle management for campaigns.
 * Queries the status-priority-index GSI for active campaigns filtered
 * by current date range.
 *
 * Follows the same DI-friendly pattern as DynamoFeatureStoreClient:
 * accepts an optional DynamoDBDocumentClient for testability.
 */
export class DynamoCampaignManager implements CampaignManager {
  private readonly docClient: DynamoDBDocumentClient;
  private readonly tableName: string;
  private readonly gsiName: string;

  constructor(
    tableName: string,
    gsiName: string = 'status-priority-index',
    docClient?: DynamoDBDocumentClient,
  ) {
    this.tableName = tableName;
    this.gsiName = gsiName;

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
   * Create a new campaign in 'draft' status.
   *
   * Generates a unique campaignId and sets timestamps.
   * Requirement 8.1: Register campaign with all required attributes.
   */
  async createCampaign(config: CreateCampaignInput): Promise<CampaignConfig> {
    const now = new Date().toISOString();
    const campaign: CampaignConfig = {
      ...config,
      campaignId: this.generateId(),
      status: 'draft',
      createdAt: now,
      updatedAt: now,
    };

    await this.docClient.send(
      new PutCommand({
        TableName: this.tableName,
        Item: campaign,
      }),
    );

    return campaign;
  }

  /**
   * Get a single campaign by ID.
   * Returns null if the campaign does not exist.
   */
  async getCampaign(campaignId: string): Promise<CampaignConfig | null> {
    const result = await this.docClient.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { campaignId },
      }),
    );

    return (result.Item as CampaignConfig) ?? null;
  }

  /**
   * Update mutable campaign attributes.
   * Only allowed when campaign is in 'draft' or 'paused' status.
   */
  async updateCampaign(campaignId: string, updates: UpdateCampaignInput): Promise<CampaignConfig> {
    const existing = await this.getCampaign(campaignId);
    if (!existing) {
      throw new Error(`Campaign ${campaignId} not found`);
    }

    if (existing.status !== 'draft' && existing.status !== 'paused') {
      throw new Error(`Cannot update campaign in '${existing.status}' status. Must be 'draft' or 'paused'.`);
    }

    const now = new Date().toISOString();
    const updateEntries = Object.entries(updates).filter(([, v]) => v !== undefined);

    if (updateEntries.length === 0) {
      return existing;
    }

    const expressionParts: string[] = ['#updatedAt = :updatedAt'];
    const expressionAttributeNames: Record<string, string> = { '#updatedAt': 'updatedAt' };
    const expressionAttributeValues: Record<string, unknown> = { ':updatedAt': now };

    for (const [key, value] of updateEntries) {
      const attrName = `#${key}`;
      const attrValue = `:${key}`;
      expressionParts.push(`${attrName} = ${attrValue}`);
      expressionAttributeNames[attrName] = key;
      expressionAttributeValues[attrValue] = value;
    }

    const result = await this.docClient.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { campaignId },
        UpdateExpression: `SET ${expressionParts.join(', ')}`,
        ExpressionAttributeNames: expressionAttributeNames,
        ExpressionAttributeValues: expressionAttributeValues,
        ReturnValues: 'ALL_NEW',
      }),
    );

    return result.Attributes as CampaignConfig;
  }

  /**
   * Activate a campaign (transitions from 'draft' or 'paused' to 'active').
   *
   * Requirement 8.2: Campaign is made available for evaluation.
   */
  async activateCampaign(campaignId: string): Promise<CampaignConfig> {
    return this.transitionStatus(campaignId, 'active', ['draft', 'paused']);
  }

  /**
   * Pause an active campaign.
   *
   * Requirement 8.4: Paused campaign is excluded from evaluations
   * without affecting other active campaigns.
   */
  async pauseCampaign(campaignId: string): Promise<CampaignConfig> {
    return this.transitionStatus(campaignId, 'paused', ['active']);
  }

  /**
   * Complete a campaign (terminal state from 'active' or 'paused').
   *
   * Requirement 8.3: Campaign is deactivated and excluded from evaluations.
   */
  async completeCampaign(campaignId: string): Promise<CampaignConfig> {
    return this.transitionStatus(campaignId, 'completed', ['active', 'paused']);
  }

  /**
   * Query active campaigns using GSI, filtered by current date range.
   *
   * Uses status-priority-index (PK=status, SK=priority DESC) to find
   * all campaigns with status='active', then filters to those whose
   * [startDate, endDate] range contains the current timestamp.
   *
   * Requirement 8.2, 8.3: Campaigns are evaluated only within their date range.
   */
  async getActiveCampaigns(): Promise<CampaignConfig[]> {
    const now = new Date().toISOString();

    const result = await this.docClient.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: this.gsiName,
        KeyConditionExpression: '#status = :status',
        FilterExpression: '#startDate <= :now AND #endDate >= :now',
        ExpressionAttributeNames: {
          '#status': 'status',
          '#startDate': 'startDate',
          '#endDate': 'endDate',
        },
        ExpressionAttributeValues: {
          ':status': 'active',
          ':now': now,
        },
        ScanIndexForward: false, // highest priority first
      }),
    );

    return (result.Items as CampaignConfig[]) ?? [];
  }

  /**
   * Evaluate whether a client matches a campaign's segment criteria and eligibility rules.
   *
   * Checks:
   * 1. Segment criteria (ageRange, products, regions)
   * 2. Eligibility rules (field-operator-value comparisons against client features)
   *
   * Returns true if the client passes ALL criteria and rules.
   */
  evaluateEligibility(clientProfile: ClientProfile, campaign: CampaignConfig): boolean {
    // Check segment criteria
    if (!this.matchesSegmentCriteria(clientProfile, campaign.segmentCriteria)) {
      return false;
    }

    // Check all eligibility rules
    for (const rule of campaign.eligibilityRules) {
      if (!this.evaluateRule(clientProfile, rule)) {
        return false;
      }
    }

    return true;
  }

  // --- Private helpers ---

  /**
   * Transition campaign status with validation of allowed source states.
   */
  private async transitionStatus(
    campaignId: string,
    targetStatus: CampaignConfig['status'],
    allowedFromStatuses: CampaignConfig['status'][],
  ): Promise<CampaignConfig> {
    const existing = await this.getCampaign(campaignId);
    if (!existing) {
      throw new Error(`Campaign ${campaignId} not found`);
    }

    if (!allowedFromStatuses.includes(existing.status)) {
      throw new Error(
        `Cannot transition campaign from '${existing.status}' to '${targetStatus}'. Allowed from: ${allowedFromStatuses.join(', ')}`,
      );
    }

    const now = new Date().toISOString();

    const result = await this.docClient.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { campaignId },
        UpdateExpression: 'SET #status = :status, #updatedAt = :updatedAt',
        ExpressionAttributeNames: {
          '#status': 'status',
          '#updatedAt': 'updatedAt',
        },
        ExpressionAttributeValues: {
          ':status': targetStatus,
          ':updatedAt': now,
        },
        ReturnValues: 'ALL_NEW',
      }),
    );

    return result.Attributes as CampaignConfig;
  }

  /**
   * Check if a client profile matches the campaign's segment criteria.
   */
  private matchesSegmentCriteria(clientProfile: ClientProfile, criteria: SegmentCriteria): boolean {
    // Check age range
    if (criteria.ageRange) {
      const age = clientProfile.demographics['age'] as number | undefined;
      if (age === undefined) {
        return false;
      }
      if (age < criteria.ageRange.min || age > criteria.ageRange.max) {
        return false;
      }
    }

    // Check required products
    if (criteria.products && criteria.products.length > 0) {
      const clientProducts = clientProfile.products['activeProducts'] as string[] | undefined;
      if (!clientProducts || !Array.isArray(clientProducts)) {
        return false;
      }
      const hasAllProducts = criteria.products.every((p) => clientProducts.includes(p));
      if (!hasAllProducts) {
        return false;
      }
    }

    // Check regions
    if (criteria.regions && criteria.regions.length > 0) {
      const clientRegion = clientProfile.demographics['region'] as string | undefined;
      if (!clientRegion) {
        return false;
      }
      if (!criteria.regions.includes(clientRegion)) {
        return false;
      }
    }

    return true;
  }

  /**
   * Evaluate a single eligibility rule against the client profile.
   * Resolves the field from the flattened client profile (all categories).
   */
  private evaluateRule(clientProfile: ClientProfile, rule: EligibilityRule): boolean {
    const fieldValue = this.resolveField(clientProfile, rule.field);

    switch (rule.operator) {
      case 'eq':
        return fieldValue === rule.value;
      case 'neq':
        return fieldValue !== rule.value;
      case 'gt':
        return typeof fieldValue === 'number' && typeof rule.value === 'number' && fieldValue > rule.value;
      case 'lt':
        return typeof fieldValue === 'number' && typeof rule.value === 'number' && fieldValue < rule.value;
      case 'gte':
        return typeof fieldValue === 'number' && typeof rule.value === 'number' && fieldValue >= rule.value;
      case 'lte':
        return typeof fieldValue === 'number' && typeof rule.value === 'number' && fieldValue <= rule.value;
      case 'in':
        return Array.isArray(rule.value) && rule.value.includes(fieldValue);
      case 'not_in':
        return Array.isArray(rule.value) && !rule.value.includes(fieldValue);
      case 'contains':
        return Array.isArray(fieldValue) && fieldValue.includes(rule.value as string);
      default:
        return false;
    }
  }

  /**
   * Resolve a field path from the client profile.
   * Supports dot notation (e.g., 'demographics.age') or flat lookup across all categories.
   */
  private resolveField(clientProfile: ClientProfile, field: string): FeatureValue | undefined {
    // Support dot notation: 'category.fieldName'
    if (field.includes('.')) {
      const [category, fieldName] = field.split('.', 2);
      const categoryData = (clientProfile as Record<string, unknown>)[category];
      if (categoryData && typeof categoryData === 'object') {
        return (categoryData as Record<string, FeatureValue>)[fieldName];
      }
      return undefined;
    }

    // Flat lookup: search all categories in order
    const categories: Array<Record<string, FeatureValue>> = [
      clientProfile.demographics,
      clientProfile.products,
      clientProfile.behavior,
      clientProfile.session,
    ];

    for (const cat of categories) {
      if (field in cat) {
        return cat[field];
      }
    }

    return undefined;
  }

  /**
   * Generate a unique campaign ID.
   */
  private generateId(): string {
    const timestamp = Date.now().toString(36);
    const random = Math.random().toString(36).substring(2, 10);
    return `camp_${timestamp}_${random}`;
  }
}
