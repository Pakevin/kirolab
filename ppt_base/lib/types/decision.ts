/**
 * Interfaces for the decision engine (Lambda + API Gateway).
 */

import { OfferContent } from './campaigns';

/**
 * Incoming recommendation request from a digital channel.
 */
export interface RecommendationRequest {
  clientId: string;
  channel: 'mobile_app' | 'web';
  context?: {
    currentPage?: string;
    deviceType?: string;
    sessionDuration?: number;
  };
}

/**
 * Response from the decision engine with the selected offer.
 */
export interface RecommendationResponse {
  clientId: string;
  offer?: SelectedOffer;
  decisionId: string;
  latencyMs: number;
  reason: 'offer_selected' | 'no_eligible_campaigns' | 'frequency_limit_reached' | 'score_below_threshold';
}

/**
 * The selected offer to be presented to the client.
 */
export interface SelectedOffer {
  campaignId: string;
  campaignName: string;
  offerContent: OfferContent;
  propensityScore: number;
  priority: number;
}
