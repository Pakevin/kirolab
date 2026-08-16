# Implementation Plan: Motor de Campañas Personalizadas

## Overview

Implementación del motor de campañas personalizadas usando AWS CDK con TypeScript. El plan se estructura en capas incrementales: primero la infraestructura base y tipos compartidos, luego cada componente funcional (ingesta, Feature Store, scoring, motor de decisión, frecuencia, campañas, reentrenamiento, observabilidad), y finalmente la integración y wiring entre componentes. Se incluyen property-based tests con fast-check para validar las 12 propiedades de correctness definidas en el diseño.

## Tasks

- [x] 1. Set up project structure, shared types, and CDK app scaffold
  - [x] 1.1 Initialize CDK project and define shared interfaces
    - Create CDK app entry point (`bin/app.ts`) and main stack file (`lib/personalized-campaigns-stack.ts`)
    - Create `lib/types/` directory with all shared TypeScript interfaces: `ClientEvent`, `ClientFeatures`, `ClientProfile`, `CampaignConfig`, `SegmentCriteria`, `EligibilityRule`, `FrequencyRule`, `ClientFrequencyCounter`, `FrequencyCheckResult`, `RecommendationRequest`, `RecommendationResponse`, `SelectedOffer`, `OfferContent`, `ScoringRequest`, `ScoringResponse`, `CampaignScore`, `InteractionEvent`, `DecisionLog`, `DecisionMetrics`
    - Set up `tsconfig.json`, `package.json` with dependencies (aws-cdk-lib, constructs, fast-check for devDeps)
    - Create `jest.config.ts` for unit tests and property-based tests
    - _Requirements: All (foundation)_

  - [x] 1.2 Define CDK construct structure and naming conventions
    - Create separate construct files under `lib/constructs/`: `ingestion-pipeline.ts`, `feature-store.ts`, `scoring-platform.ts`, `decision-engine.ts`, `frequency-service.ts`, `campaign-management.ts`, `retraining-pipeline.ts`, `observability.ts`
    - Each construct exports a class extending `Construct` with typed props interfaces
    - _Requirements: All (foundation)_

- [x] 2. Implement ingestion pipeline (Kinesis + Lambda + DLQ)
  - [x] 2.1 Create Kinesis Data Stream and ingestion Lambda construct
    - Define `IngestionPipelineConstruct` with Kinesis Data Stream (10 shards), Lambda event source mapping (batch size 100, max retries 3, bisect on error), SQS Dead-Letter Queue (14 days retention)
    - Lambda configuration: Node.js 20.x, 256MB memory, 60s timeout
    - Wire Lambda as Kinesis consumer with enhanced fan-out
    - _Requirements: 1.1, 1.2, 1.3, 1.4_

  - [x] 2.2 Implement ingestion Lambda handler logic
    - Create `src/handlers/ingestion-processor.ts` with event validation, Feature Store update, S3 raw event archival, and DLQ routing for invalid events
    - Implement `validateEvent()` function with strict schema checks against `ClientEvent` interface
    - Implement retry logic with exponential backoff (base 100ms, max 3 retries) for DynamoDB writes
    - _Requirements: 1.1, 1.2, 1.4_

  - [ ]* 2.3 Write property test for invalid event routing (Property 1)
    - **Property 1: Invalid event routing to DLQ**
    - Generate arbitrary invalid event payloads (missing fields, wrong types, malformed data) and verify they are routed to DLQ without interrupting valid event processing
    - **Validates: Requirements 1.2**

- [x] 3. Implement Feature Store (DynamoDB)
  - [x] 3.1 Create Feature Store DynamoDB table construct
    - Define `FeatureStoreConstruct` with DynamoDB table: PK=clientId, SK=featureCategory, on-demand billing, TTL on `ttl` field, point-in-time recovery enabled
    - Create GSI `featureCategory-lastUpdated-index` for batch queries
    - Configure DynamoDB auto-scaling policies
    - _Requirements: 2.1, 2.2, 2.3, 2.4_

  - [x] 3.2 Implement Feature Store client library
    - Create `src/services/feature-store-client.ts` implementing `FeatureStoreClient` interface
    - Implement `getClientProfile()` with parallel queries for all 4 feature categories (demographics, products, behavior, session)
    - Implement `updateFeatures()` with conditional writes and `batchGetProfiles()` for multi-client retrieval
    - _Requirements: 2.1, 2.2, 2.3_

- [x] 4. Implement scoring platform (SageMaker)
  - [x] 4.1 Create SageMaker endpoint construct
    - Define `ScoringPlatformConstruct` with SageMaker Endpoint (ml.m5.xlarge, 2 min instances), auto-scaling policy (target tracking on InvocationsPerInstance), production variant + shadow variant for A/B testing
    - Include SageMaker Model Registry resource
    - _Requirements: 3.1, 3.2_

  - [x] 4.2 Implement scoring service client
    - Create `src/services/scoring-service.ts` implementing `ScoringService` interface
    - Implement `getScores()` with SageMaker Runtime invocation, circuit breaker pattern (open after 5 failures in 30s, half-open at 60s), and fallback to priority-based selection
    - Implement `getModelHealth()` for endpoint health checks
    - _Requirements: 3.1, 3.2, 3.4_

  - [ ]* 4.3 Write property test for score output range (Property 2)
    - **Property 2: Score output range invariant**
    - Generate arbitrary client profiles and campaign sets, verify all propensity scores are within [0.0, 1.0]
    - **Validates: Requirements 3.2**

- [x] 5. Implement frequency service (DynamoDB tables + logic)
  - [x] 5.1 Create frequency DynamoDB tables construct
    - Define `FrequencyServiceConstruct` with two DynamoDB tables: `FrequencyCounters` (PK=clientId, SK=counterKey, TTL for auto-expiration) and `FrequencyRules` (PK=ruleId)
    - On-demand billing for both tables
    - _Requirements: 5.1, 5.2, 5.3, 5.4_

  - [x] 5.2 Implement frequency service logic
    - Create `src/services/frequency-service.ts` implementing `FrequencyService` interface
    - Implement `checkLimits()`: query counters for daily/weekly/monthly periods, compare against rules, check minimum interval
    - Implement `incrementCounter()`: atomic increment with DynamoDB UpdateExpression, set TTL based on period
    - Implement `getRules()` and `updateRule()` for rule management
    - _Requirements: 5.1, 5.2, 5.3, 5.4, 5.5_

  - [ ]* 5.3 Write property test for frequency limit enforcement (Property 4)
    - **Property 4: Frequency limit enforcement**
    - Generate arbitrary frequency rules and counter states, verify that when count >= max for any period, check returns denied
    - **Validates: Requirements 5.1, 5.3**

  - [ ]* 5.4 Write property test for minimum interval enforcement (Property 5)
    - **Property 5: Minimum interval enforcement**
    - Generate arbitrary timestamps and interval configurations, verify denial when elapsed time < configured minimum
    - **Validates: Requirements 5.2**

  - [ ]* 5.5 Write property test for category independence (Property 6)
    - **Property 6: Category-independent frequency limits**
    - Generate multi-category counter states, verify reaching limit in one category does not affect other categories
    - **Validates: Requirements 5.4**

- [x] 6. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 7. Implement decision engine (Lambda + API Gateway)
  - [x] 7.1 Create API Gateway and decision Lambda construct
    - Define `DecisionEngineConstruct` with REST API Gateway (throttling, usage plan), Lambda function (Node.js 20.x, 512MB, 10s timeout, provisioned concurrency 100, reserved concurrency 1000)
    - Configure API Gateway route `POST /recommendations` pointing to Lambda
    - _Requirements: 4.1, 4.2, 4.3, 4.4_

  - [x] 7.2 Implement decision engine handler logic
    - Create `src/handlers/decision-engine.ts` implementing the `DecisionEngine` interface
    - Implement full recommendation flow: fetch client profile → get scores from SageMaker → evaluate eligibility rules → apply frequency rules → select best offer → log decision → return response
    - Implement `evaluateCampaigns()`: filter by date range, status, segment criteria, eligibility rules
    - Implement `selectBestOffer()`: select highest score among eligible campaigns, break ties by priority
    - Include fallback logic: if SageMaker unavailable, select by priority only
    - _Requirements: 4.1, 4.2, 4.3, 4.4_

  - [ ]* 7.3 Write property test for optimal campaign selection (Property 3)
    - **Property 3: Optimal campaign selection**
    - Generate arbitrary scored campaigns with frequency states, verify the engine selects the highest-score campaign that passes frequency rules (tie-break by priority)
    - **Validates: Requirements 4.2**

  - [ ]* 7.4 Write property test for decision log completeness (Property 12)
    - **Property 12: Decision log completeness**
    - Generate arbitrary recommendation scenarios, verify every decision log contains clientId, campaigns considered, scores, and selected offer or reason
    - **Validates: Requirements 9.5**

- [x] 8. Implement campaign management (DynamoDB + API)
  - [x] 8.1 Create campaigns DynamoDB table construct
    - Define campaigns table with PK=campaignId, GSI `status-priority-index` (PK=status, SK=priority)
    - On-demand billing, point-in-time recovery
    - _Requirements: 8.1, 8.5_

  - [x] 8.2 Implement campaign management service
    - Create `src/services/campaign-manager.ts` with CRUD operations for campaigns
    - Implement campaign lifecycle: create (draft) → activate (by date or manual) → pause → resume → complete (by end date)
    - Implement `getActiveCampaigns()` query using GSI, filtered by current date range
    - Implement segment criteria and eligibility rule evaluation
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.5_

  - [ ]* 8.3 Write property test for campaign round-trip (Property 9)
    - **Property 9: Campaign registration round-trip**
    - Generate arbitrary valid campaign configurations, register then read back, verify all attributes are preserved identically
    - **Validates: Requirements 8.1**

  - [ ]* 8.4 Write property test for campaign date-based lifecycle (Property 10)
    - **Property 10: Campaign date-based lifecycle**
    - Generate arbitrary date ranges and current timestamps, verify campaign is included in evaluations if and only if timestamp is within [startDate, endDate] and status is not paused/draft
    - **Validates: Requirements 8.2, 8.3**

  - [ ]* 8.5 Write property test for campaign pause isolation (Property 11)
    - **Property 11: Campaign pause isolation**
    - Generate sets of active campaigns, pause one, verify only that campaign is excluded and all others remain in evaluation set
    - **Validates: Requirements 8.4**

- [x] 9. Implement interaction tracking and metrics
  - [x] 9.1 Create interactions table and metrics pipeline construct
    - Define `Interactions` DynamoDB table (PK=interactionId, SK=clientId-timestamp), GSI `campaignId-timestamp-index`
    - Define S3 bucket for interaction data lake with lifecycle rules
    - _Requirements: 6.1, 6.2, 6.3, 6.4_

  - [x] 9.2 Implement interaction recording and metrics calculation
    - Create `src/services/interaction-service.ts` for recording interaction events
    - Implement interaction recording in decision engine flow (impression event on offer served)
    - Implement metrics calculator: aggregate impressions, clicks, conversions, conversion_rate per campaign per period
    - _Requirements: 6.1, 6.2, 6.3, 6.4_

  - [ ]* 9.3 Write property test for interaction event completeness (Property 7)
    - **Property 7: Interaction event completeness**
    - Generate arbitrary interactions, verify every recorded event contains non-empty timestamp, valid clientId, valid campaignId, and valid actionType
    - **Validates: Requirements 6.1**

  - [ ]* 9.4 Write property test for metrics aggregation correctness (Property 8)
    - **Property 8: Metrics aggregation correctness**
    - Generate arbitrary sets of interaction events, verify computed metrics satisfy: impressions = count(impression), clicks = count(click), conversions = count(conversion), conversion_rate = conversions / impressions (or 0 if impressions = 0)
    - **Validates: Requirements 6.3**

- [x] 10. Implement retraining pipeline (Step Functions + EventBridge)
  - [x] 10.1 Create retraining orchestration construct
    - Define `RetrainingPipelineConstruct` with EventBridge scheduled rule (daily cron, configurable), Step Functions state machine with stages: ExtractData → PrepareDataset → TrainModel → EvaluateModel → CompareWithProduction → conditional Deploy/Keep
    - Include retry logic (1 retry on failure) and alert on second failure via SNS
    - S3 bucket for training datasets and model artifacts
    - _Requirements: 7.1, 7.2, 7.3, 7.4_

  - [x] 10.2 Implement Step Functions state machine definition
    - Create `src/stepfunctions/retraining-definition.ts` with ASL (Amazon States Language) definition via CDK
    - Implement states: data extraction from S3, SageMaker Training Job invocation, model evaluation, metric comparison (AUC-ROC), conditional model promotion to endpoint
    - Implement error handling: catch training failures, route to retry, then alert on second failure
    - _Requirements: 7.1, 7.2, 7.3, 7.4, 3.3, 3.4_

- [x] 11. Implement observability (CloudWatch + QuickSight)
  - [x] 11.1 Create observability construct
    - Define `ObservabilityConstruct` with CloudWatch custom metrics namespace `PersonalizedCampaigns/DecisionEngine`
    - Create CloudWatch Alarms: P99 latency > 300ms (5 min), Error Rate > 1% (5 min), Retraining failure, Feature Store throttling
    - Create CloudWatch Dashboard with key metrics panels
    - Set up SNS topics for alarm notifications
    - _Requirements: 9.1, 9.2, 9.3, 9.4_

  - [x] 11.2 Implement structured logging and metrics emission
    - Create `src/services/metrics-emitter.ts` for publishing custom CloudWatch metrics from Lambda
    - Implement `DecisionLog` structured logging in decision engine with all required fields (clientId, campaigns evaluated, scores, selected offer, latencies)
    - Implement latency tracking (total, feature store, scoring, frequency check)
    - _Requirements: 9.1, 9.2, 9.5_

- [x] 12. Checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [ ] 13. Integration and wiring
  - [x] 13.1 Wire all constructs in main stack
    - Compose all constructs in `lib/personalized-campaigns-stack.ts`
    - Configure IAM roles and permissions between components (Lambda → DynamoDB, Lambda → SageMaker, Lambda → Kinesis, Step Functions → SageMaker, EventBridge → Step Functions)
    - Set up environment variables for Lambda functions with table names, endpoint names, stream ARNs
    - Configure VPC settings if needed for SageMaker access
    - _Requirements: All_

  - [x] 13.2 Write CDK infrastructure assertion tests
    - Create `test/infrastructure.test.ts` with CDK Template assertions
    - Verify DynamoDB tables have on-demand billing and PITR enabled
    - Verify Lambda functions have correct runtime, memory, and provisioned concurrency
    - Verify CloudWatch alarms have correct thresholds and evaluation periods
    - Verify Kinesis stream has correct shard count
    - Verify SageMaker endpoint has min 2 instances
    - Verify API Gateway has throttling configured
    - _Requirements: All (infrastructure validation)_

  - [ ]* 13.3 Write integration tests for end-to-end flows
    - Test ingestion flow: event → Kinesis → Lambda → DynamoDB update
    - Test decision flow: request → API GW → Lambda → DynamoDB + SageMaker → response
    - Test frequency enforcement: reach limit → next request returns empty
    - Test retraining trigger: EventBridge → Step Functions initiation
    - _Requirements: 1.1, 4.1, 5.3, 7.1_

- [x] 14. Final checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

## Notes

- Tasks marked with `*` are optional and can be skipped for faster MVP
- Each task references specific requirements for traceability
- Checkpoints ensure incremental validation
- Property tests validate universal correctness properties from the design document using fast-check
- Unit tests validate specific examples and edge cases
- CDK infrastructure tests use Template assertions (not PBT) to verify CloudFormation output
- The implementation produces valid IaC code (CDK TypeScript) but does not deploy to a real AWS account
- All Lambda handler code is written as standalone modules that can be tested locally with mocks

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2"] },
    { "id": 2, "tasks": ["2.1", "3.1", "5.1", "8.1", "9.1"] },
    { "id": 3, "tasks": ["2.2", "3.2", "4.1", "5.2", "8.2", "9.2", "11.1"] },
    { "id": 4, "tasks": ["2.3", "4.2", "5.3", "5.4", "5.5", "8.3", "8.4", "8.5", "9.3", "9.4", "11.2"] },
    { "id": 5, "tasks": ["4.3", "7.1", "10.1"] },
    { "id": 6, "tasks": ["7.2", "10.2"] },
    { "id": 7, "tasks": ["7.3", "7.4", "13.1"] },
    { "id": 8, "tasks": ["13.2", "13.3"] }
  ]
}
```
