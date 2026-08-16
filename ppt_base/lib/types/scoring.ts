/**
 * Interfaces for the ML scoring platform (SageMaker).
 */

import { ClientProfile } from './feature-store';
import { CampaignConfig } from './campaigns';

/**
 * Request to the scoring service for propensity scores.
 */
export interface ScoringRequest {
  clientId: string;
  clientFeatures: ClientProfile;
  campaigns: CampaignConfig[];
}

/**
 * Response from the scoring service with propensity scores.
 */
export interface ScoringResponse {
  clientId: string;
  scores: CampaignScore[];
  modelVersion: string;
  inferenceLatencyMs: number;
}

/**
 * Propensity score for a single client-campaign pair.
 */
export interface CampaignScore {
  campaignId: string;
  propensityScore: number; // 0.0 to 1.0
  confidence: number;      // 0.0 to 1.0
}
