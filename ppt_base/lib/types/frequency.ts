/**
 * Interfaces for the frequency service (rules and counters).
 */

/**
 * Frequency rule configuration that limits offer exposure per category.
 */
export interface FrequencyRule {
  ruleId: string;
  campaignCategory: 'credit' | 'insurance' | 'investments' | 'all';
  maxPerDay: number;
  maxPerWeek: number;
  maxPerMonth: number;
  minIntervalMinutes: number;
  isActive: boolean;
  updatedAt: string;
}

/**
 * Per-client frequency counter stored in DynamoDB.
 * counterKey format: '{category}#{period}' e.g., 'credit#daily'
 */
export interface ClientFrequencyCounter {
  clientId: string;                   // Partition Key
  counterKey: string;                 // Sort Key: '{category}#{period}'
  count: number;
  lastOfferTimestamp: string;
  periodStart: string;
  ttl: number;                        // Auto-expiration at end of period
}

/**
 * Result of checking frequency limits for a client/category pair.
 */
export interface FrequencyCheckResult {
  isAllowed: boolean;
  reason?: 'daily_limit' | 'weekly_limit' | 'monthly_limit' | 'min_interval';
  remainingDaily: number;
  remainingWeekly: number;
  remainingMonthly: number;
}
