/**
 * Barrel export for all shared types used across the Personalized Campaigns Engine.
 */

// Events
export { ClientEvent, InteractionEvent } from './events';

// Feature Store
export { FeatureValue, ClientFeatures, ClientProfile } from './feature-store';

// Campaigns
export { CampaignConfig, SegmentCriteria, EligibilityRule, OfferContent } from './campaigns';

// Frequency
export { FrequencyRule, ClientFrequencyCounter, FrequencyCheckResult } from './frequency';

// Scoring
export { ScoringRequest, ScoringResponse, CampaignScore } from './scoring';

// Decision
export { RecommendationRequest, RecommendationResponse, SelectedOffer } from './decision';

// Observability
export { DecisionLog, DecisionMetrics } from './observability';
