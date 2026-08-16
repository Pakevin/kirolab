import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  QueryCommand,
  UpdateCommand,
  ScanCommand,
  PutCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  FrequencyRule,
  ClientFrequencyCounter,
  FrequencyCheckResult,
} from '../../lib/types/frequency';

/**
 * Interface for the Frequency Service as defined in the design document.
 */
export interface FrequencyService {
  checkLimits(clientId: string, campaignCategory: string): Promise<FrequencyCheckResult>;
  incrementCounter(clientId: string, campaignCategory: string): Promise<void>;
  getRules(category?: string): Promise<FrequencyRule[]>;
  updateRule(rule: FrequencyRule): Promise<void>;
}

/**
 * Period types for frequency counters.
 */
const PERIODS = ['daily', 'weekly', 'monthly'] as const;
type Period = (typeof PERIODS)[number];

/**
 * DynamoDB-backed Frequency Service.
 *
 * Manages per-client frequency counters and rules to enforce offer exposure
 * limits. Uses atomic DynamoDB UpdateExpressions for counter increments and
 * TTL for automatic period expiration.
 *
 * Designed for DI-friendly testing by accepting an optional DynamoDBDocumentClient.
 *
 * Requirement 5.1: Configure max offers per client per day, week, and month.
 * Requirement 5.2: Configure minimum interval between consecutive offers.
 * Requirement 5.3: Exclude client when limit reached until period resets.
 * Requirement 5.4: Differentiated limits by campaign category.
 * Requirement 5.5: Apply updated rules without restart.
 */
export class DynamoFrequencyService implements FrequencyService {
  private readonly docClient: DynamoDBDocumentClient;
  private readonly countersTableName: string;
  private readonly rulesTableName: string;

  constructor(
    countersTableName: string,
    rulesTableName: string,
    docClient?: DynamoDBDocumentClient,
  ) {
    this.countersTableName = countersTableName;
    this.rulesTableName = rulesTableName;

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
   * Check whether a client is allowed to receive an offer in a given category.
   *
   * Queries frequency rules for the category (and 'all'), then fetches the
   * client's current counters and compares against limits. Also checks the
   * minimum interval constraint.
   *
   * Requirement 5.1: Check daily/weekly/monthly limits.
   * Requirement 5.2: Check minimum interval.
   * Requirement 5.3: Deny when limit reached.
   * Requirement 5.4: Category-specific limits.
   */
  async checkLimits(clientId: string, campaignCategory: string): Promise<FrequencyCheckResult> {
    // Fetch applicable rules (category-specific + 'all')
    const rules = await this.getApplicableRules(campaignCategory);

    if (rules.length === 0) {
      // No rules configured — allow by default
      return {
        isAllowed: true,
        remainingDaily: Infinity,
        remainingWeekly: Infinity,
        remainingMonthly: Infinity,
      };
    }

    // Fetch client's current counters for this category
    const counters = await this.getCounters(clientId, campaignCategory);

    // Aggregate limits from all applicable rules (use the most restrictive)
    const maxPerDay = Math.min(...rules.map(r => r.maxPerDay));
    const maxPerWeek = Math.min(...rules.map(r => r.maxPerWeek));
    const maxPerMonth = Math.min(...rules.map(r => r.maxPerMonth));
    const minIntervalMinutes = Math.max(...rules.map(r => r.minIntervalMinutes));

    // Get current counts
    const dailyCount = this.getCountForPeriod(counters, 'daily');
    const weeklyCount = this.getCountForPeriod(counters, 'weekly');
    const monthlyCount = this.getCountForPeriod(counters, 'monthly');

    // Calculate remaining
    const remainingDaily = Math.max(0, maxPerDay - dailyCount);
    const remainingWeekly = Math.max(0, maxPerWeek - weeklyCount);
    const remainingMonthly = Math.max(0, maxPerMonth - monthlyCount);

    // Check minimum interval
    if (minIntervalMinutes > 0) {
      const lastTimestamp = this.getLastOfferTimestamp(counters);
      if (lastTimestamp) {
        const elapsedMs = Date.now() - new Date(lastTimestamp).getTime();
        const elapsedMinutes = elapsedMs / (1000 * 60);
        if (elapsedMinutes < minIntervalMinutes) {
          return {
            isAllowed: false,
            reason: 'min_interval',
            remainingDaily,
            remainingWeekly,
            remainingMonthly,
          };
        }
      }
    }

    // Check period limits
    if (dailyCount >= maxPerDay) {
      return {
        isAllowed: false,
        reason: 'daily_limit',
        remainingDaily: 0,
        remainingWeekly,
        remainingMonthly,
      };
    }

    if (weeklyCount >= maxPerWeek) {
      return {
        isAllowed: false,
        reason: 'weekly_limit',
        remainingDaily,
        remainingWeekly: 0,
        remainingMonthly,
      };
    }

    if (monthlyCount >= maxPerMonth) {
      return {
        isAllowed: false,
        reason: 'monthly_limit',
        remainingDaily,
        remainingWeekly,
        remainingMonthly: 0,
      };
    }

    return {
      isAllowed: true,
      remainingDaily,
      remainingWeekly,
      remainingMonthly,
    };
  }

  /**
   * Atomically increment frequency counters for all periods (daily, weekly, monthly).
   *
   * Uses DynamoDB UpdateExpression with ADD for atomic increment. Sets TTL
   * based on period end time for automatic cleanup. Also updates
   * lastOfferTimestamp on each counter.
   *
   * Requirement 5.3: Counters track offers per period.
   */
  async incrementCounter(clientId: string, campaignCategory: string): Promise<void> {
    const now = new Date();
    const timestamp = now.toISOString();

    const updates = PERIODS.map((period) => {
      const counterKey = `${campaignCategory}#${period}`;
      const ttl = this.computeTtl(now, period);
      const periodStart = this.computePeriodStart(now, period);

      return this.docClient.send(
        new UpdateCommand({
          TableName: this.countersTableName,
          Key: {
            clientId,
            counterKey,
          },
          UpdateExpression:
            'ADD #count :inc SET #lastOffer = :ts, #periodStart = :periodStart, #ttl = :ttl',
          ExpressionAttributeNames: {
            '#count': 'count',
            '#lastOffer': 'lastOfferTimestamp',
            '#periodStart': 'periodStart',
            '#ttl': 'ttl',
          },
          ExpressionAttributeValues: {
            ':inc': 1,
            ':ts': timestamp,
            ':periodStart': periodStart,
            ':ttl': ttl,
          },
        }),
      );
    });

    await Promise.all(updates);
  }

  /**
   * Get all frequency rules, optionally filtered by campaign category.
   *
   * Performs a DynamoDB Scan on the rules table and filters client-side
   * for active rules matching the category or 'all'.
   *
   * Requirement 5.5: Rules are read fresh on each call (no caching).
   */
  async getRules(category?: string): Promise<FrequencyRule[]> {
    const items: FrequencyRule[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;

    do {
      const response = await this.docClient.send(
        new ScanCommand({
          TableName: this.rulesTableName,
          ExclusiveStartKey: exclusiveStartKey,
        }),
      );

      if (response.Items) {
        items.push(...(response.Items as unknown as FrequencyRule[]));
      }

      exclusiveStartKey = response.LastEvaluatedKey;
    } while (exclusiveStartKey);

    if (category) {
      return items.filter(
        (rule) => rule.campaignCategory === category || rule.campaignCategory === 'all',
      );
    }

    return items;
  }

  /**
   * Create or update a frequency rule.
   *
   * Uses PutCommand to upsert the rule in the rules table.
   *
   * Requirement 5.5: Updated rules take effect on next request.
   */
  async updateRule(rule: FrequencyRule): Promise<void> {
    await this.docClient.send(
      new PutCommand({
        TableName: this.rulesTableName,
        Item: {
          ...rule,
          updatedAt: new Date().toISOString(),
        },
      }),
    );
  }

  // ─── Private helpers ────────────────────────────────────────────────────────

  /**
   * Fetch active rules applicable to a campaign category.
   * Returns rules where category matches or is 'all'.
   */
  private async getApplicableRules(campaignCategory: string): Promise<FrequencyRule[]> {
    const allRules = await this.getRules(campaignCategory);
    return allRules.filter((rule) => rule.isActive);
  }

  /**
   * Fetch all counters for a client in a specific category.
   */
  private async getCounters(
    clientId: string,
    campaignCategory: string,
  ): Promise<ClientFrequencyCounter[]> {
    const response = await this.docClient.send(
      new QueryCommand({
        TableName: this.countersTableName,
        KeyConditionExpression: 'clientId = :pk AND begins_with(counterKey, :prefix)',
        ExpressionAttributeValues: {
          ':pk': clientId,
          ':prefix': `${campaignCategory}#`,
        },
      }),
    );

    return (response.Items ?? []) as unknown as ClientFrequencyCounter[];
  }

  /**
   * Extract the count for a specific period from the counter list.
   */
  private getCountForPeriod(counters: ClientFrequencyCounter[], period: Period): number {
    const counter = counters.find((c) => c.counterKey.endsWith(`#${period}`));
    return counter?.count ?? 0;
  }

  /**
   * Get the most recent lastOfferTimestamp from any counter.
   */
  private getLastOfferTimestamp(counters: ClientFrequencyCounter[]): string | undefined {
    let latest: string | undefined;
    for (const counter of counters) {
      if (counter.lastOfferTimestamp) {
        if (!latest || counter.lastOfferTimestamp > latest) {
          latest = counter.lastOfferTimestamp;
        }
      }
    }
    return latest;
  }

  /**
   * Compute TTL (Unix epoch seconds) for a counter based on period end.
   * - daily: end of current UTC day
   * - weekly: end of current UTC week (Sunday)
   * - monthly: end of current UTC month
   */
  private computeTtl(now: Date, period: Period): number {
    switch (period) {
      case 'daily': {
        const endOfDay = new Date(Date.UTC(
          now.getUTCFullYear(),
          now.getUTCMonth(),
          now.getUTCDate() + 1,
          0, 0, 0,
        ));
        return Math.floor(endOfDay.getTime() / 1000);
      }
      case 'weekly': {
        const dayOfWeek = now.getUTCDay(); // 0=Sunday
        const daysUntilEndOfWeek = 7 - dayOfWeek;
        const endOfWeek = new Date(Date.UTC(
          now.getUTCFullYear(),
          now.getUTCMonth(),
          now.getUTCDate() + daysUntilEndOfWeek,
          0, 0, 0,
        ));
        return Math.floor(endOfWeek.getTime() / 1000);
      }
      case 'monthly': {
        const endOfMonth = new Date(Date.UTC(
          now.getUTCFullYear(),
          now.getUTCMonth() + 1,
          1,
          0, 0, 0,
        ));
        return Math.floor(endOfMonth.getTime() / 1000);
      }
    }
  }

  /**
   * Compute the start of the current period as ISO string.
   */
  private computePeriodStart(now: Date, period: Period): string {
    switch (period) {
      case 'daily': {
        return new Date(Date.UTC(
          now.getUTCFullYear(),
          now.getUTCMonth(),
          now.getUTCDate(),
          0, 0, 0,
        )).toISOString();
      }
      case 'weekly': {
        const dayOfWeek = now.getUTCDay();
        const startOfWeek = new Date(Date.UTC(
          now.getUTCFullYear(),
          now.getUTCMonth(),
          now.getUTCDate() - dayOfWeek,
          0, 0, 0,
        ));
        return startOfWeek.toISOString();
      }
      case 'monthly': {
        return new Date(Date.UTC(
          now.getUTCFullYear(),
          now.getUTCMonth(),
          1,
          0, 0, 0,
        )).toISOString();
      }
    }
  }
}
