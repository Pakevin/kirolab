/**
 * Interfaces for campaign configuration and management.
 */

/**
 * Full campaign configuration as stored in DynamoDB.
 */
export interface CampaignConfig {
  campaignId: string;                 // Partition Key
  name: string;
  status: 'draft' | 'active' | 'paused' | 'completed';
  category: 'credit' | 'insurance' | 'investments';
  segmentCriteria: SegmentCriteria;
  eligibilityRules: EligibilityRule[];
  priority: number;                   // 1-100, higher = more priority
  startDate: string;                  // ISO 8601
  endDate: string;                    // ISO 8601
  offerContent: OfferContent;
  minScoreThreshold: number;          // Minimum score to present (0.0 - 1.0)
  createdAt: string;
  updatedAt: string;
}

/**
 * Segment targeting criteria for a campaign.
 */
export interface SegmentCriteria {
  ageRange?: { min: number; max: number };
  products?: string[];
  regions?: string[];
  customFilters?: Record<string, unknown>;
}

/**
 * Single eligibility rule evaluated against client features.
 */
export interface EligibilityRule {
  field: string;
  operator: 'eq' | 'neq' | 'gt' | 'lt' | 'gte' | 'lte' | 'in' | 'not_in' | 'contains';
  value: unknown;
}

/**
 * Creative content of an offer to be presented to the client.
 */
export interface OfferContent {
  title: string;
  description: string;
  imageUrl?: string;
  ctaText: string;
  ctaUrl: string;
}
