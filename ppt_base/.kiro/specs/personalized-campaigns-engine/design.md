# Design Document: Motor de Campañas Personalizadas

## Overview

El motor de campañas personalizadas es un sistema de decisión en tiempo real que selecciona la oferta óptima para cada cliente del banco cuando accede a sus canales digitales (app móvil y web). El sistema combina un pipeline de ingesta en streaming, un Feature Store de baja latencia, un modelo de ML para scoring de propensión, y un motor de reglas de frecuencia para evitar sobreexposición.

### Decisiones clave de diseño

1. **IaC con AWS CDK (TypeScript)**: Se elige CDK sobre CloudFormation y Terraform porque:
   - Permite expresar la infraestructura con un lenguaje de programación real (TypeScript), facilitando abstracciones, loops y condicionales
   - Ofrece constructos L2/L3 de alto nivel que reducen boilerplate para servicios AWS
   - Integración nativa con el ecosistema AWS (sintetiza a CloudFormation)
   - El equipo puede compartir patrones como constructos reutilizables
   - Mejor soporte para testing de infraestructura con assertions sobre el template generado

2. **Kinesis Data Streams** como bus de eventos (vs MSK): Menor overhead operativo, integración nativa con Lambda y escalado automático para el volumen esperado (10K eventos/s).

3. **DynamoDB** como Feature Store online: Latencia single-digit ms garantizada, escalado automático, y TTL nativo para expiración de features de sesión.

4. **SageMaker Endpoints** para inferencia en tiempo real: Optimizado para ML serving con auto-scaling y A/B testing nativo para blue-green deployments del modelo.

5. **Lambda** para el Motor de Decisión: Escalado automático a 1000+ concurrencias, sin gestión de servidores, latencia cold-start controlada con Provisioned Concurrency.

### Restricciones de escala

| Métrica | Objetivo |
|---------|----------|
| Clientes elegibles | 4 millones |
| Latencia recomendación | < 300 ms end-to-end |
| Campañas simultáneas | > 50 |
| Throughput pico ingesta | 10,000 eventos/s |
| Disponibilidad Feature Store | 99.9% |
| Reentrenamiento | Diario automático |

## Architecture

### Diagrama de arquitectura de alto nivel

```mermaid
flowchart TB
    subgraph Canales["Canales Digitales"]
        APP[App Móvil]
        WEB[Web Banking]
    end

    subgraph Ingesta["Pipeline de Ingesta"]
        KDS[Kinesis Data Streams]
        LI[Lambda - Ingesta Processor]
        DLQ[SQS Dead-Letter Queue]
    end

    subgraph Storage["Almacenamiento"]
        DDB[(DynamoDB - Feature Store Online)]
        S3B[S3 - Data Lake / Feature Store Offline]
        LF[Lake Formation - Governance]
    end

    subgraph ML["ML Platform"]
        SM_EP[SageMaker Endpoint - Scoring]
        SM_TR[SageMaker Training Job]
        SM_REG[SageMaker Model Registry]
    end

    subgraph Decision["Motor de Decisión"]
        APIGW[API Gateway]
        LMD[Lambda - Decision Engine]
        RULES[(DynamoDB - Reglas y Campañas)]
        FREQ[(DynamoDB - Contadores de Frecuencia)]
    end

    subgraph Orchestration["Orquestación"]
        SF[Step Functions - Reentrenamiento]
        EB[EventBridge - Scheduler]
    end

    subgraph Observability["Observabilidad"]
        CW[CloudWatch Metrics & Logs]
        CWA[CloudWatch Alarms]
        QS[QuickSight - Dashboards]
    end

    APP & WEB -->|eventos comportamiento| KDS
    APP & WEB -->|solicitud recomendación| APIGW

    KDS --> LI
    LI -->|actualizar features| DDB
    LI -->|error/reintentos| DLQ
    LI -->|raw events| S3B

    APIGW --> LMD
    LMD -->|consultar perfil| DDB
    LMD -->|obtener scores| SM_EP
    LMD -->|verificar reglas| RULES
    LMD -->|verificar/actualizar contadores| FREQ
    LMD -->|registrar decisión| KDS

    S3B --> SM_TR
    SM_TR --> SM_REG
    SM_REG -->|deploy modelo| SM_EP

    EB -->|trigger diario| SF
    SF -->|orquestar| SM_TR

    LMD --> CW
    CW --> CWA
    S3B --> QS
```

### Flujo de datos principal

1. **Ingesta**: Eventos de comportamiento del cliente → Kinesis → Lambda → DynamoDB (Feature Store) + S3 (Data Lake)
2. **Decisión**: Solicitud de recomendación → API Gateway → Lambda (Decision Engine) → consulta DynamoDB + invoca SageMaker → respuesta con oferta
3. **Reentrenamiento**: EventBridge (cron) → Step Functions → SageMaker Training → Model Registry → Deploy a Endpoint
4. **Métricas**: Eventos de interacción → Kinesis → S3 → procesamiento batch → métricas de campaña

## Components and Interfaces

### 1. Pipeline de Ingesta (Kinesis + Lambda)

**Responsabilidad**: Capturar eventos de comportamiento en tiempo real y alimentar el Feature Store.

```typescript
// Interfaz del evento de entrada
interface ClientEvent {
  eventId: string;
  clientId: string;
  eventType: 'navigation' | 'transaction' | 'interaction' | 'session_start' | 'session_end';
  timestamp: string; // ISO 8601
  channel: 'mobile_app' | 'web';
  payload: Record<string, unknown>;
}

// Interfaz del procesador de ingesta
interface IngestProcessor {
  processEvent(event: ClientEvent): Promise<void>;
  validateEvent(event: unknown): event is ClientEvent;
  updateFeatureStore(clientId: string, features: FeatureUpdate): Promise<void>;
}
```

**Configuración**:
- Kinesis: 10 shards (soporta ~10K registros/s con margen)
- Lambda: 10 consumers concurrentes, batch size 100, max retries 3
- DLQ: SQS con retención 14 días

### 2. Feature Store (DynamoDB)

**Responsabilidad**: Almacenar y servir features del cliente con latencia < 50ms.

```typescript
// Modelo de Feature Store
interface ClientFeatures {
  clientId: string;                    // Partition Key
  featureCategory: string;             // Sort Key: 'demographics' | 'products' | 'behavior' | 'session'
  features: Record<string, FeatureValue>;
  lastUpdated: string;                 // ISO 8601
  ttl?: number;                        // TTL para features de sesión
}

type FeatureValue = number | string | boolean | string[];

// Interfaz de consulta
interface FeatureStoreClient {
  getClientProfile(clientId: string): Promise<ClientProfile>;
  updateFeatures(clientId: string, category: string, features: Record<string, FeatureValue>): Promise<void>;
  batchGetProfiles(clientIds: string[]): Promise<ClientProfile[]>;
}

interface ClientProfile {
  clientId: string;
  demographics: Record<string, FeatureValue>;
  products: Record<string, FeatureValue>;
  behavior: Record<string, FeatureValue>;
  session: Record<string, FeatureValue>;
}
```

**Configuración DynamoDB**:
- Tabla: On-Demand capacity (auto-scaling)
- GSI: `featureCategory-lastUpdated-index` para queries batch
- TTL en campo `ttl` para features de sesión (expiración automática)
- Point-in-time recovery habilitado

### 3. Modelo de Scoring (SageMaker)

**Responsabilidad**: Calcular el score de propensión para cada par cliente-campaña.

```typescript
// Interfaz de solicitud de scoring
interface ScoringRequest {
  clientId: string;
  clientFeatures: ClientProfile;
  campaigns: CampaignConfig[];
}

// Interfaz de respuesta de scoring
interface ScoringResponse {
  clientId: string;
  scores: CampaignScore[];
  modelVersion: string;
  inferenceLatencyMs: number;
}

interface CampaignScore {
  campaignId: string;
  propensityScore: number; // 0.0 a 1.0
  confidence: number;      // 0.0 a 1.0
}

// Interfaz del servicio de scoring
interface ScoringService {
  getScores(request: ScoringRequest): Promise<ScoringResponse>;
  getModelHealth(): Promise<ModelHealthStatus>;
}
```

**Configuración SageMaker**:
- Endpoint: ml.m5.xlarge (2 instancias mínimo para HA)
- Auto-scaling: target tracking en InvocationsPerInstance
- Variante de producción + variante shadow para A/B testing

### 4. Motor de Decisión (Lambda)

**Responsabilidad**: Orquestar la selección de la oferta óptima en < 300ms.

```typescript
// Interfaz de solicitud de recomendación
interface RecommendationRequest {
  clientId: string;
  channel: 'mobile_app' | 'web';
  context?: {
    currentPage?: string;
    deviceType?: string;
    sessionDuration?: number;
  };
}

// Interfaz de respuesta de recomendación
interface RecommendationResponse {
  clientId: string;
  offer?: SelectedOffer;
  decisionId: string;
  latencyMs: number;
  reason: 'offer_selected' | 'no_eligible_campaigns' | 'frequency_limit_reached' | 'score_below_threshold';
}

interface SelectedOffer {
  campaignId: string;
  campaignName: string;
  offerContent: OfferContent;
  propensityScore: number;
  priority: number;
}

interface OfferContent {
  title: string;
  description: string;
  imageUrl?: string;
  ctaText: string;
  ctaUrl: string;
}

// Flujo del motor de decisión
interface DecisionEngine {
  recommend(request: RecommendationRequest): Promise<RecommendationResponse>;
  evaluateCampaigns(clientProfile: ClientProfile, campaigns: CampaignConfig[]): CampaignConfig[];
  applyFrequencyRules(clientId: string, eligibleCampaigns: CampaignScore[]): Promise<CampaignScore[]>;
  selectBestOffer(filteredScores: CampaignScore[], campaigns: CampaignConfig[]): SelectedOffer | null;
}
```

**Configuración Lambda**:
- Runtime: Node.js 20.x
- Memory: 512 MB
- Timeout: 10 segundos
- Provisioned Concurrency: 100 instancias (evitar cold starts)
- Reserved Concurrency: 1000

### 5. Reglas de Frecuencia (DynamoDB)

**Responsabilidad**: Gestionar contadores de exposición y aplicar límites.

```typescript
// Modelo de reglas de frecuencia
interface FrequencyRule {
  ruleId: string;
  campaignCategory: 'credit' | 'insurance' | 'investments' | 'all';
  maxPerDay: number;
  maxPerWeek: number;
  maxPerMonth: number;
  minIntervalMinutes: number;
  isActive: boolean;
  updatedAt: string;
}

// Modelo de contadores por cliente
interface ClientFrequencyCounter {
  clientId: string;                   // Partition Key
  counterKey: string;                 // Sort Key: '{category}#{period}' e.g., 'credit#daily'
  count: number;
  lastOfferTimestamp: string;
  periodStart: string;
  ttl: number;                        // Auto-expiración al final del período
}

// Interfaz del servicio de frecuencia
interface FrequencyService {
  checkLimits(clientId: string, campaignCategory: string): Promise<FrequencyCheckResult>;
  incrementCounter(clientId: string, campaignCategory: string): Promise<void>;
  getRules(category?: string): Promise<FrequencyRule[]>;
  updateRule(rule: FrequencyRule): Promise<void>;
}

interface FrequencyCheckResult {
  isAllowed: boolean;
  reason?: 'daily_limit' | 'weekly_limit' | 'monthly_limit' | 'min_interval';
  remainingDaily: number;
  remainingWeekly: number;
  remainingMonthly: number;
}
```

### 6. Gestión de Campañas (DynamoDB + API)

**Responsabilidad**: CRUD de campañas y gestión de ciclo de vida.

```typescript
// Modelo de campaña
interface CampaignConfig {
  campaignId: string;                 // Partition Key
  name: string;
  status: 'draft' | 'active' | 'paused' | 'completed';
  category: 'credit' | 'insurance' | 'investments';
  segmentCriteria: SegmentCriteria;
  eligibilityRules: EligibilityRule[];
  priority: number;                   // 1-100, mayor = más prioritaria
  startDate: string;                  // ISO 8601
  endDate: string;                    // ISO 8601
  offerContent: OfferContent;
  minScoreThreshold: number;          // Score mínimo para presentar (0.0 - 1.0)
  createdAt: string;
  updatedAt: string;
}

interface SegmentCriteria {
  ageRange?: { min: number; max: number };
  products?: string[];
  regions?: string[];
  customFilters?: Record<string, unknown>;
}

interface EligibilityRule {
  field: string;
  operator: 'eq' | 'neq' | 'gt' | 'lt' | 'gte' | 'lte' | 'in' | 'not_in' | 'contains';
  value: unknown;
}
```

### 7. Pipeline de Reentrenamiento (Step Functions)

**Responsabilidad**: Orquestar el reentrenamiento diario del modelo con validación automática.

```mermaid
stateDiagram-v2
    [*] --> ExtractData
    ExtractData --> PrepareDataset
    PrepareDataset --> TrainModel
    TrainModel --> EvaluateModel
    EvaluateModel --> CompareWithProduction
    CompareWithProduction --> DeployNewModel: AUC mejoró
    CompareWithProduction --> KeepCurrentModel: AUC no mejoró
    DeployNewModel --> UpdateRegistry
    UpdateRegistry --> NotifySuccess
    KeepCurrentModel --> NotifyNoImprovement
    NotifySuccess --> [*]
    NotifyNoImprovement --> [*]
    
    TrainModel --> RetryTraining: Error
    RetryTraining --> TrainModel: Intento 2
    RetryTraining --> AlertOps: Segundo fallo
    AlertOps --> [*]
```

### 8. Observabilidad (CloudWatch + QuickSight)

**Responsabilidad**: Monitorear salud del sistema y métricas de negocio.

```typescript
// Métricas emitidas por el Motor de Decisión
interface DecisionMetrics {
  namespace: 'PersonalizedCampaigns/DecisionEngine';
  metrics: {
    'Latency': number;           // ms - con dimensiones p50, p95, p99
    'Throughput': number;        // solicitudes/s
    'ErrorRate': number;         // porcentaje
    'OffersServed': number;      // contador
    'NoOfferAvailable': number;  // contador
    'FrequencyLimitHit': number; // contador
    'ScoreBelowThreshold': number; // contador
  };
}

// Estructura de log de decisión
interface DecisionLog {
  decisionId: string;
  timestamp: string;
  clientId: string;
  campaignsEvaluated: number;
  campaignsEligible: number;
  campaignsAfterFrequency: number;
  selectedCampaignId?: string;
  selectedScore?: number;
  totalLatencyMs: number;
  featureStoreLatencyMs: number;
  scoringLatencyMs: number;
  frequencyCheckLatencyMs: number;
  reason: string;
}
```

**Alarmas configuradas**:
- P99 Latencia > 300ms durante 5 min → alerta
- Error Rate > 1% durante 5 min → alerta
- Reentrenamiento fallido → alerta
- Feature Store throttling → alerta

## Data Models

### DynamoDB Tables

#### Tabla: `FeatureStore`
| Atributo | Tipo | Clave |
|----------|------|-------|
| clientId | String | PK |
| featureCategory | String | SK |
| features | Map | - |
| lastUpdated | String | - |
| ttl | Number | TTL |

#### Tabla: `Campaigns`
| Atributo | Tipo | Clave |
|----------|------|-------|
| campaignId | String | PK |
| status | String | - |
| category | String | - |
| priority | Number | - |
| startDate | String | - |
| endDate | String | - |
| segmentCriteria | Map | - |
| eligibilityRules | List | - |
| offerContent | Map | - |
| minScoreThreshold | Number | - |

**GSI**: `status-priority-index` (PK: status, SK: priority) para queries de campañas activas ordenadas por prioridad.

#### Tabla: `FrequencyCounters`
| Atributo | Tipo | Clave |
|----------|------|-------|
| clientId | String | PK |
| counterKey | String | SK |
| count | Number | - |
| lastOfferTimestamp | String | - |
| periodStart | String | - |
| ttl | Number | TTL |

#### Tabla: `FrequencyRules`
| Atributo | Tipo | Clave |
|----------|------|-------|
| ruleId | String | PK |
| campaignCategory | String | - |
| maxPerDay | Number | - |
| maxPerWeek | Number | - |
| maxPerMonth | Number | - |
| minIntervalMinutes | Number | - |
| isActive | Boolean | - |

#### Tabla: `Interactions`
| Atributo | Tipo | Clave |
|----------|------|-------|
| interactionId | String | PK |
| clientId-timestamp | String | SK |
| clientId | String | - |
| campaignId | String | - |
| actionType | String | - |
| timestamp | String | - |
| decisionId | String | - |

**GSI**: `campaignId-timestamp-index` para métricas por campaña.

### S3 Data Lake Structure

```
s3://bank-campaigns-datalake/
├── raw/
│   ├── events/year=YYYY/month=MM/day=DD/    # Eventos crudos de Kinesis
│   └── interactions/year=YYYY/month=MM/day=DD/
├── processed/
│   ├── features/                             # Features offline calculadas
│   └── training-datasets/                    # Datasets para reentrenamiento
├── models/
│   ├── training-output/                      # Artefactos de entrenamiento
│   └── evaluation-reports/                   # Reportes de métricas del modelo
└── analytics/
    └── campaign-metrics/                     # Métricas agregadas para QuickSight
```

### Modelo de eventos en Kinesis

```typescript
// Evento en el stream de ingesta
interface KinesisEventRecord {
  partitionKey: string;  // clientId (distribución uniforme)
  data: ClientEvent;
  sequenceNumber: string;
  approximateArrivalTimestamp: number;
}

// Evento de interacción (stream separado o mismo stream con routing)
interface InteractionEvent {
  interactionId: string;
  decisionId: string;
  clientId: string;
  campaignId: string;
  actionType: 'impression' | 'click' | 'conversion' | 'dismiss';
  timestamp: string;
  channel: 'mobile_app' | 'web';
  metadata?: Record<string, unknown>;
}
```

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system — essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

### Property 1: Invalid event routing to DLQ

*For any* event payload that does not conform to the `ClientEvent` schema (missing required fields, incorrect types, malformed data), the ingestion processor SHALL route that event to the dead-letter queue and SHALL continue processing valid events in the same batch without interruption.

**Validates: Requirements 1.2**

### Property 2: Score output range invariant

*For any* valid client profile and any set of active campaigns, the scoring function SHALL produce a propensity score that is a number within the closed interval [0.0, 1.0] for every client-campaign pair evaluated.

**Validates: Requirements 3.2**

### Property 3: Optimal campaign selection

*For any* set of active campaigns with computed propensity scores and frequency rule states, the decision engine SHALL select the campaign with the highest propensity score among those that pass all applicable frequency rules. If multiple campaigns share the highest score, the one with highest priority SHALL be selected.

**Validates: Requirements 4.2**

### Property 4: Frequency limit enforcement

*For any* client and any frequency rule configuration (maxPerDay, maxPerWeek, maxPerMonth), if the client's offer count for any period has reached or exceeded its configured maximum, the frequency check SHALL return denied and the client SHALL be excluded from receiving new offers in that category until the period resets.

**Validates: Requirements 5.1, 5.3**

### Property 5: Minimum interval enforcement

*For any* client with a last-offer timestamp and any configured minimum interval (in minutes), if the elapsed time since the last offer is less than the configured minimum interval, the frequency check SHALL return denied regardless of counter values.

**Validates: Requirements 5.2**

### Property 6: Category-independent frequency limits

*For any* client and any two distinct campaign categories, reaching the frequency limit in one category SHALL NOT affect the client's eligibility for offers in a different category. Each category's counters operate independently.

**Validates: Requirements 5.4**

### Property 7: Interaction event completeness

*For any* client interaction with a presented offer (impression, click, conversion, or dismiss), the recorded interaction event SHALL contain a non-empty timestamp, a valid clientId, a valid campaignId, and a valid actionType.

**Validates: Requirements 6.1**

### Property 8: Metrics aggregation correctness

*For any* set of interaction events for a campaign in a given period, the computed metrics SHALL satisfy: impressions = count of 'impression' events, clicks = count of 'click' events, conversions = count of 'conversion' events, and conversion_rate = conversions / impressions (or 0 if impressions = 0).

**Validates: Requirements 6.3**

### Property 9: Campaign registration round-trip

*For any* valid campaign configuration with all required attributes (name, segment, eligibility rules, priority, start date, end date, offer content), registering the campaign and then reading it back SHALL return an identical configuration with all attributes preserved.

**Validates: Requirements 8.1**

### Property 10: Campaign date-based lifecycle

*For any* campaign with a configured start date and end date, and *for any* current timestamp: the campaign SHALL be included in evaluations if and only if the current timestamp is within [startDate, endDate] and the campaign status is not 'paused' or 'draft'.

**Validates: Requirements 8.2, 8.3**

### Property 11: Campaign pause isolation

*For any* set of active campaigns, pausing one specific campaign SHALL result in only that campaign being excluded from evaluations. All other campaigns that were active before the pause SHALL remain in the evaluation set unchanged.

**Validates: Requirements 8.4**

### Property 12: Decision log completeness

*For any* recommendation request processed by the decision engine, the structured decision log SHALL contain: the evaluated clientId, the number of campaigns considered, the computed scores, and the selected offer (or reason for no offer).

**Validates: Requirements 9.5**

## Error Handling

### Estrategia general

El sistema implementa un enfoque de "fail gracefully" donde ningún error individual debe detener el flujo principal ni afectar a otros clientes.

### Errores en ingesta (Pipeline de Datos)

| Escenario | Manejo | Componente |
|-----------|--------|------------|
| Evento con formato inválido | Registrar en DLQ, continuar procesando | Lambda Ingesta |
| Fallo al escribir en Feature Store | Reintentar 3 veces con backoff exponencial, luego DLQ | Lambda Ingesta |
| Kinesis throttling | Backpressure automático via enhanced fan-out | Kinesis |
| Lambda timeout | Evento regresa al shard, reintento automático | Lambda + Kinesis |

### Errores en motor de decisión

| Escenario | Manejo | Respuesta |
|-----------|--------|-----------|
| Feature Store timeout (>50ms) | Usar features en caché local (stale por máx 5 min) | Oferta con features parciales |
| SageMaker Endpoint no disponible | Retornar oferta basada en prioridad sin score ML | Fallback a reglas estáticas |
| SageMaker latencia >100ms | Circuit breaker, fallback a último score cacheado | Oferta con score stale |
| Error en frequency check | Asumir "permitido" (fail-open para no perder ventas) | Oferta normal con flag |
| Ninguna campaña elegible | Retornar respuesta vacía con reason code | `no_eligible_campaigns` |
| Lambda cold start | Provisioned Concurrency elimina cold starts en p99 | N/A - prevenido |

### Errores en reentrenamiento

| Escenario | Manejo | Impacto |
|-----------|--------|---------|
| Training job falla | Reintentar 1 vez automáticamente | Modelo en producción no se afecta |
| Segundo fallo consecutivo | Alertar equipo de operaciones, mantener modelo actual | Sin impacto en producción |
| Nuevo modelo peor que actual (AUC inferior) | No promover, alertar Data Science | Modelo actual sigue activo |
| Dataset insuficiente (<90 días) | Alertar, intentar con datos disponibles | Decisión manual requerida |

### Patrones de resiliencia

- **Circuit Breaker**: En llamadas a SageMaker Endpoint (open después de 5 fallos en 30s, half-open cada 60s)
- **Retry con exponential backoff**: En escrituras a DynamoDB (base 100ms, max 3 reintentos)
- **Dead-Letter Queues**: Para eventos que no pueden procesarse después de reintentos
- **Graceful degradation**: El motor siempre retorna una respuesta (vacía si no hay oferta), nunca un error HTTP 5xx al canal

## Testing Strategy

### Enfoque dual: Unit Tests + Property-Based Tests

La estrategia de testing combina pruebas de ejemplo específicas con pruebas basadas en propiedades para validar la lógica de negocio del motor de decisión.

### Librería de Property-Based Testing

**fast-check** (TypeScript): Librería madura para PBT en el ecosistema Node.js/TypeScript, que es el runtime seleccionado para las Lambdas.

### Property-Based Tests

Cada propiedad del documento de diseño se implementará como un test con mínimo 100 iteraciones:

| Property | Test | Generadores necesarios |
|----------|------|----------------------|
| P1: Invalid event routing | Generar payloads inválidos, verificar routing a DLQ | `arbitraryInvalidEvent()` |
| P2: Score range invariant | Generar perfiles y campañas, verificar scores ∈ [0,1] | `arbitraryClientProfile()`, `arbitraryCampaigns()` |
| P3: Optimal selection | Generar scores + frequency states, verificar selección máxima | `arbitraryScoredCampaigns()`, `arbitraryFrequencyState()` |
| P4: Frequency limit | Generar reglas y contadores, verificar enforcement | `arbitraryFrequencyRule()`, `arbitraryCounter()` |
| P5: Min interval | Generar timestamps e intervalos, verificar denegación | `arbitraryTimestamp()`, `arbitraryInterval()` |
| P6: Category independence | Generar contadores multi-categoría, verificar aislamiento | `arbitraryMultiCategoryState()` |
| P7: Interaction completeness | Generar interacciones, verificar campos requeridos | `arbitraryInteraction()` |
| P8: Metrics correctness | Generar sets de eventos, verificar agregaciones | `arbitraryInteractionSet()` |
| P9: Campaign round-trip | Generar configs de campaña, verificar serialización | `arbitraryCampaignConfig()` |
| P10: Date lifecycle | Generar fechas y timestamps, verificar elegibilidad | `arbitraryDateRange()`, `arbitraryTimestamp()` |
| P11: Pause isolation | Generar sets de campañas, pausar una, verificar aislamiento | `arbitraryCampaignSet()` |
| P12: Log completeness | Generar decisiones, verificar campos de log | `arbitraryDecisionScenario()` |

**Configuración**: Cada test ejecuta mínimo 100 iteraciones.
**Tag format**: `Feature: personalized-campaigns-engine, Property {N}: {title}`

### Unit Tests (Example-Based)

| Componente | Escenarios a cubrir |
|------------|-------------------|
| Event Validator | Eventos válidos pasan, campos faltantes detectados, tipos incorrectos rechazados |
| Scoring Service | Mock SageMaker - respuestas válidas, timeout, error |
| Decision Engine | Campaña seleccionada correctamente, sin campañas elegibles, fallback |
| Frequency Service | Límite exacto (edge), primer oferta del día, reset de período |
| Campaign Manager | CRUD completo, activación/desactivación por fecha, pausa/resume |
| Model Promotion | Nuevo modelo mejor → deploy, peor → mantener, error → alerta |
| Metrics Calculator | Cero interacciones, solo impresiones, conversión rate edge cases |

### Integration Tests

| Flujo | Validación |
|-------|-----------|
| Ingesta E2E | Evento → Kinesis → Lambda → DynamoDB en <5s |
| Decisión E2E | Request → API GW → Lambda → DynamoDB + SageMaker → Response <300ms |
| Reentrenamiento E2E | EventBridge → Step Functions → SageMaker Training → Model Registry → Endpoint update |
| Frecuencia E2E | Alcanzar límite → siguiente request retorna vacío |

### Smoke Tests

| Check | Validación |
|-------|-----------|
| Feature Store schema | 4 categorías de features soportadas |
| CloudWatch alarms | Alarmas de latencia y error rate configuradas |
| DynamoDB availability | Multi-AZ, on-demand capacity configurado |
| SageMaker Endpoint | Endpoint responde a invocaciones de health check |

### CDK Infrastructure Tests (Snapshot + Assertions)

Para la IaC en CDK, se usarán **CDK Assertions** que verifican el template CloudFormation generado:

```typescript
// Ejemplo de assertion de infraestructura
import { Template } from 'aws-cdk-lib/assertions';

// Verificar que DynamoDB tiene on-demand billing
template.hasResourceProperties('AWS::DynamoDB::Table', {
  BillingMode: 'PAY_PER_REQUEST',
  PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true }
});

// Verificar que Lambda tiene Provisioned Concurrency
template.hasResourceProperties('AWS::Lambda::Function', {
  Runtime: 'nodejs20.x',
  MemorySize: 512
});

// Verificar alarmas de CloudWatch
template.hasResourceProperties('AWS::CloudWatch::Alarm', {
  MetricName: 'Duration',
  Threshold: 300,
  EvaluationPeriods: 5
});
```

Estas pruebas de infraestructura NO usan PBT (son snapshot/assertion tests contra el template generado).

