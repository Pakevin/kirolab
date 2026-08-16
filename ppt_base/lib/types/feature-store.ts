/**
 * Interfaces for the Feature Store (DynamoDB).
 */

export type FeatureValue = number | string | boolean | string[];

/**
 * Raw Feature Store record as stored in DynamoDB.
 */
export interface ClientFeatures {
  clientId: string;                    // Partition Key
  featureCategory: string;             // Sort Key: 'demographics' | 'products' | 'behavior' | 'session'
  features: Record<string, FeatureValue>;
  lastUpdated: string;                 // ISO 8601
  ttl?: number;                        // TTL for session features
}

/**
 * Aggregated client profile combining all feature categories.
 */
export interface ClientProfile {
  clientId: string;
  demographics: Record<string, FeatureValue>;
  products: Record<string, FeatureValue>;
  behavior: Record<string, FeatureValue>;
  session: Record<string, FeatureValue>;
}
