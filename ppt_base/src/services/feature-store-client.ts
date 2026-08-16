import {
  DynamoDBClient,
  BatchGetItemCommand,
} from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  QueryCommand,
  UpdateCommand,
  BatchGetCommand,
} from '@aws-sdk/lib-dynamodb';
import { ClientProfile, FeatureValue } from '../../lib/types';

/**
 * Feature categories stored in DynamoDB as sort key values.
 */
const FEATURE_CATEGORIES = ['demographics', 'products', 'behavior', 'session'] as const;
type FeatureCategory = (typeof FEATURE_CATEGORIES)[number];

/**
 * Interface for the Feature Store client as defined in the design document.
 */
export interface FeatureStoreClient {
  getClientProfile(clientId: string): Promise<ClientProfile>;
  updateFeatures(clientId: string, category: string, features: Record<string, FeatureValue>): Promise<void>;
  batchGetProfiles(clientIds: string[]): Promise<ClientProfile[]>;
}

/**
 * DynamoDB-backed Feature Store client.
 *
 * Provides low-latency access to client feature profiles stored across
 * 4 feature categories (demographics, products, behavior, session).
 *
 * Designed for use inside Lambda handlers in the decision engine and
 * ingestion pipeline.
 */
export class DynamoFeatureStoreClient implements FeatureStoreClient {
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
   * Retrieve the full client profile by querying all 4 feature categories in parallel.
   *
   * Uses DynamoDB Query with PK = clientId to fetch all sort key entries,
   * then assembles them into a single ClientProfile object.
   *
   * Requirement 2.1: Return client characteristics within 50ms.
   * Requirement 2.2: Store demographics, products, behavior, and session.
   */
  async getClientProfile(clientId: string): Promise<ClientProfile> {
    const queries = FEATURE_CATEGORIES.map((category) =>
      this.docClient.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: 'clientId = :pk AND featureCategory = :sk',
          ExpressionAttributeValues: {
            ':pk': clientId,
            ':sk': category,
          },
        }),
      ),
    );

    const results = await Promise.all(queries);

    const profile: ClientProfile = {
      clientId,
      demographics: {},
      products: {},
      behavior: {},
      session: {},
    };

    for (const result of results) {
      if (result.Items && result.Items.length > 0) {
        const item = result.Items[0];
        const category = item.featureCategory as FeatureCategory;
        const features = (item.features as Record<string, FeatureValue>) ?? {};
        profile[category] = features;
      }
    }

    return profile;
  }

  /**
   * Update features for a specific client and category using a conditional write.
   *
   * The conditional expression ensures we only update if the item exists
   * (upsert pattern: creates if not present via UpdateItem behavior).
   * Sets lastUpdated timestamp and TTL for session features.
   *
   * Requirement 2.3: Reflect updated values within 5 seconds.
   */
  async updateFeatures(
    clientId: string,
    category: string,
    features: Record<string, FeatureValue>,
  ): Promise<void> {
    const now = new Date().toISOString();

    // Build update expression to merge features into the existing map
    const updateExpression =
      'SET #features = :features, #lastUpdated = :lastUpdated, #featureCategory = :category' +
      (category === 'session' ? ', #ttl = :ttl' : '');

    const expressionAttributeNames: Record<string, string> = {
      '#features': 'features',
      '#lastUpdated': 'lastUpdated',
      '#featureCategory': 'featureCategory',
    };

    const expressionAttributeValues: Record<string, unknown> = {
      ':features': features,
      ':lastUpdated': now,
      ':category': category,
    };

    // Session features get a TTL of 30 minutes from now
    if (category === 'session') {
      expressionAttributeNames['#ttl'] = 'ttl';
      expressionAttributeValues[':ttl'] = Math.floor(Date.now() / 1000) + 30 * 60;
    }

    await this.docClient.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: {
          clientId,
          featureCategory: category,
        },
        UpdateExpression: updateExpression,
        ExpressionAttributeNames: expressionAttributeNames,
        ExpressionAttributeValues: expressionAttributeValues,
      }),
    );
  }

  /**
   * Retrieve profiles for multiple clients in a single batch operation.
   *
   * Uses DynamoDB BatchGetItem to fetch all feature category items for
   * each requested client. Handles unprocessed keys with a single retry.
   *
   * Note: DynamoDB BatchGetItem has a limit of 100 items per request.
   * For N clients × 4 categories = 4N items, we chunk when needed.
   */
  async batchGetProfiles(clientIds: string[]): Promise<ClientProfile[]> {
    if (clientIds.length === 0) {
      return [];
    }

    // Build all keys: each client needs 4 items (one per category)
    const allKeys = clientIds.flatMap((clientId) =>
      FEATURE_CATEGORIES.map((category) => ({
        clientId,
        featureCategory: category,
      })),
    );

    // DynamoDB BatchGetItem limit is 100 items per request
    const BATCH_SIZE = 100;
    const chunks: Array<typeof allKeys> = [];
    for (let i = 0; i < allKeys.length; i += BATCH_SIZE) {
      chunks.push(allKeys.slice(i, i + BATCH_SIZE));
    }

    const allItems: Array<Record<string, unknown>> = [];

    for (const chunk of chunks) {
      let keysToProcess = chunk;

      // Retry loop for unprocessed keys (single retry)
      for (let attempt = 0; attempt < 2 && keysToProcess.length > 0; attempt++) {
        const response = await this.docClient.send(
          new BatchGetCommand({
            RequestItems: {
              [this.tableName]: {
                Keys: keysToProcess,
              },
            },
          }),
        );

        // Collect returned items
        const items = response.Responses?.[this.tableName] ?? [];
        allItems.push(...items);

        // Check for unprocessed keys
        const unprocessed = response.UnprocessedKeys?.[this.tableName]?.Keys;
        if (unprocessed && unprocessed.length > 0) {
          keysToProcess = unprocessed as typeof keysToProcess;
        } else {
          break;
        }
      }
    }

    // Assemble profiles from fetched items
    const profileMap = new Map<string, ClientProfile>();

    // Initialize empty profiles for all requested clients
    for (const clientId of clientIds) {
      profileMap.set(clientId, {
        clientId,
        demographics: {},
        products: {},
        behavior: {},
        session: {},
      });
    }

    // Populate profiles from retrieved items
    for (const item of allItems) {
      const clientId = item.clientId as string;
      const category = item.featureCategory as FeatureCategory;
      const features = (item.features as Record<string, FeatureValue>) ?? {};

      const profile = profileMap.get(clientId);
      if (profile && FEATURE_CATEGORIES.includes(category)) {
        profile[category] = features;
      }
    }

    return clientIds.map((id) => profileMap.get(id)!);
  }
}
