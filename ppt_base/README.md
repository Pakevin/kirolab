# Motor de Campañas Personalizadas

> Sistema de decisión en tiempo real que selecciona la oferta óptima para cada cliente del banco en sus canales digitales, combinando datos de comportamiento, ML scoring y reglas de frecuencia.

**Proyecto:** Kiro Lab — NTT DATA 2025  
**Stack:** AWS CDK (TypeScript) · Serverless · ML  
**Estado:** Arquitectura como Código (IaC)

---

## Tabla de Contenidos

- [Problema de Negocio](#problema-de-negocio)
- [Arquitectura](#arquitectura)
- [Estructura del Proyecto](#estructura-del-proyecto)
- [Decisiones Técnicas](#decisiones-técnicas)
- [Requisitos Previos](#requisitos-previos)
- [Instalación y Configuración](#instalación-y-configuración)
- [Comandos Disponibles](#comandos-disponibles)
- [Specs (Spec-Driven Development)](#specs-spec-driven-development)
- [Componentes](#componentes)
- [Testing](#testing)
- [Supuestos de Escala](#supuestos-de-escala)
- [Equipo](#equipo)
- [Licencia](#licencia)

---

## Problema de Negocio

Un banco requiere entregar la oferta más relevante a cada cliente en el momento justo, dentro de sus canales digitales (app móvil y web). Actualmente las campañas se lanzan de forma **masiva y genérica**, resultando en:

- Bajas tasas de conversión
- Sobreexposición del cliente a ofertas irrelevantes
- Fatiga del usuario y deterioro de la experiencia digital
- ROI subóptimo de las campañas de marketing

### El Reto

Diseñar un motor de decisión que:

1. Calcule la mejor oferta para cada cliente en tiempo real (< 300 ms)
2. Combine datos de comportamiento, productos contratados y contexto
3. Evite sobreexponer al cliente mediante reglas de frecuencia configurables
4. Mida el impacto de cada recomendación para retroalimentar el modelo de ML

### Fuera de Alcance

No se integran canales de campaña reales (push notifications, email, SMS). El foco es la **arquitectura del motor de decisión y su pipeline de datos**.

---

## Arquitectura

### Diagrama de Alto Nivel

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

### Flujo de Datos

| # | Flujo | Descripción |
|---|-------|-------------|
| 1 | **Ingesta** | Eventos de comportamiento → Kinesis → Lambda → DynamoDB (Feature Store) + S3 (Data Lake) |
| 2 | **Decisión** | Solicitud → API Gateway → Lambda → consulta DynamoDB + invoca SageMaker → respuesta con oferta |
| 3 | **Reentrenamiento** | EventBridge (cron diario) → Step Functions → SageMaker Training → Model Registry → Deploy |
| 4 | **Métricas** | Interacciones → Kinesis → S3 → procesamiento batch → QuickSight dashboards |

---

## Estructura del Proyecto

```
ppt_base/
├── .kiro/
│   └── specs/
│       └── personalized-campaigns-engine/
│           ├── requirements.md      # Historias de usuario y criterios de aceptación
│           ├── design.md            # Arquitectura, interfaces y propiedades
│           └── tasks.md             # Tareas de implementación
├── bin/
│   └── ppt_base.ts                  # Entry point de la app CDK
├── lib/
│   ├── personalized-campaigns-stack.ts  # Stack principal
│   ├── constructs/                  # Constructos CDK por componente
│   │   ├── ingestion-pipeline.ts    # Kinesis + Lambda ingesta
│   │   ├── feature-store.ts         # DynamoDB Feature Store
│   │   ├── scoring-platform.ts      # SageMaker Endpoint + Training
│   │   ├── decision-engine.ts       # API Gateway + Lambda decisión
│   │   ├── frequency-service.ts     # DynamoDB contadores + reglas
│   │   ├── campaign-management.ts   # CRUD campañas
│   │   ├── retraining-pipeline.ts   # Step Functions + EventBridge
│   │   ├── interactions.ts          # Registro de interacciones
│   │   ├── observability.ts         # CloudWatch + alarmas
│   │   └── index.ts                 # Barrel exports
│   └── types/                       # Interfaces TypeScript
│       ├── campaigns.ts
│       ├── decision.ts
│       ├── events.ts
│       ├── feature-store.ts
│       ├── frequency.ts
│       ├── observability.ts
│       ├── scoring.ts
│       └── index.ts
├── src/
│   ├── handlers/                    # Lambda handlers
│   │   ├── decision-engine.ts       # Handler del motor de decisión
│   │   └── ingestion-processor.ts   # Handler del procesador de ingesta
│   ├── services/                    # Lógica de negocio
│   │   ├── campaign-manager.ts
│   │   ├── feature-store-client.ts
│   │   ├── frequency-service.ts
│   │   ├── interaction-service.ts
│   │   ├── metrics-emitter.ts
│   │   └── scoring-service.ts
│   └── stepfunctions/
│       └── retraining-definition.ts # Definición del workflow de reentrenamiento
├── test/
│   ├── personalized-campaigns-stack.test.ts  # CDK assertions
│   ├── handlers/
│   │   └── decision-engine.test.ts
│   ├── services/
│   │   ├── campaign-manager.test.ts
│   │   ├── frequency-service.test.ts
│   │   ├── interaction-service.test.ts
│   │   ├── metrics-emitter.test.ts
│   │   └── scoring-service.test.ts
│   └── stepfunctions/
│       └── retraining-definition.test.ts
├── presentacion.html                # Resumen ejecutivo HTML (entregable)
├── README.md                        # Este archivo
├── cdk.json                         # Configuración CDK
├── package.json
├── tsconfig.json
└── jest.config.ts
```

---

## Decisiones Técnicas

### ¿Por qué AWS CDK (TypeScript)?

- **Infraestructura como código real**: Permite usar loops, condicionales y abstracciones de un lenguaje de programación completo
- **Constructos reutilizables**: Cada componente es un constructo L2/L3 que encapsula recursos relacionados
- **Testing nativo**: CDK Assertions permiten verificar el template CloudFormation generado con unit tests
- **Integración AWS nativa**: Sintetiza a CloudFormation, aprovechando todo el ecosistema

### ¿Por qué DynamoDB?

- **Latencia garantizada**: Single-digit ms en lecturas, cumple el requisito de <50ms para el Feature Store
- **Escalado automático**: On-demand capacity se adapta al tráfico sin intervención
- **TTL nativo**: Expiración automática de contadores de frecuencia y features de sesión
- **Alta disponibilidad**: Multi-AZ por defecto, 99.999% SLA

### ¿Por qué SageMaker?

- **ML serving optimizado**: Endpoints dedicados con auto-scaling basado en invocaciones
- **Model Registry**: Versionado y gobernanza de modelos
- **A/B testing nativo**: Shadow variants para validar modelos nuevos antes de promover
- **Integración con Step Functions**: Orquestación del reentrenamiento sin código custom

### ¿Por qué Lambda?

- **Escala a demanda**: 1000+ concurrencias automáticas para el motor de decisión
- **Sin gestión de servidores**: Operaciones mínimas, foco en lógica de negocio
- **Provisioned Concurrency**: Elimina cold starts en producción (latencia predecible)
- **Costo por invocación**: Pago solo por uso, eficiente en escenarios de tráfico variable

### ¿Por qué Kinesis Data Streams?

- **Menor overhead que MSK**: No requiere gestión de brokers ni ZooKeeper
- **Integración nativa con Lambda**: Consumer con event source mapping, sin polling manual
- **Escalado por shards**: 10 shards soportan ~10K eventos/s con margen
- **Retención configurable**: Replay de eventos en caso de fallo

---

## Requisitos Previos

- **Node.js** >= 18.x
- **npm** >= 9.x
- **AWS CDK CLI** >= 2.x (`npm install -g aws-cdk`)
- **TypeScript** >= 5.x (incluido como devDependency)
- **Cuenta AWS** configurada (para despliegue real, no requerida para testing)

---

## Instalación y Configuración

```bash
# Clonar el repositorio
git clone <url-del-repositorio>
cd ppt_base

# Instalar dependencias
npm install

# Verificar que compila correctamente
npx tsc --noEmit

# Sintetizar el template CloudFormation
npx cdk synth
```

---

## Comandos Disponibles

| Comando | Descripción |
|---------|-------------|
| `npm run build` | Compilar TypeScript a JavaScript |
| `npm run watch` | Compilación incremental en modo watch |
| `npm test` | Ejecutar tests unitarios con Jest |
| `npx cdk synth` | Sintetizar el template CloudFormation |
| `npx cdk diff` | Comparar cambios contra el stack desplegado |
| `npx cdk deploy` | Desplegar el stack en AWS |
| `npx cdk destroy` | Eliminar el stack desplegado |

---

## Specs (Spec-Driven Development)

Este proyecto sigue el enfoque de **Spec-Driven Development** de Kiro: primero se define QUÉ y POR QUÉ, y después se genera el código.

### Estructura de Specs

```
.kiro/specs/personalized-campaigns-engine/
├── requirements.md   # Historias de usuario y criterios de aceptación (formato EARS)
├── design.md         # Arquitectura, interfaces, propiedades de correctitud
└── tasks.md          # Tareas de implementación trazables a requirements
```

### requirements.md

Contiene 9 historias de usuario con criterios de aceptación verificables:

1. Ingesta de datos en tiempo real
2. Feature Store de baja latencia
3. Modelo de scoring de propensión
4. Motor de decisión en tiempo real
5. Reglas de frecuencia y control de sobreexposición
6. Registro de interacciones y medición de impacto
7. Reentrenamiento diario del modelo
8. Gestión de campañas
9. Observabilidad y monitoreo

### design.md

Incluye:
- Decisiones clave de diseño con justificación
- Diagrama de arquitectura (Mermaid)
- Interfaces TypeScript detalladas por componente
- Modelos de datos (DynamoDB tables, S3 structure, Kinesis events)
- 12 propiedades de correctitud formales (Correctness Properties)
- Estrategia de manejo de errores
- Estrategia de testing (unit, property-based, integration, CDK assertions)

### tasks.md

Tareas de implementación organizadas por componente, trazables a los requisitos y propiedades del design document.

---

## Componentes

### Pipeline de Ingesta (`lib/constructs/ingestion-pipeline.ts`)

Kinesis Data Streams + Lambda consumer. Captura eventos de comportamiento del cliente (navegación, transacciones, sesiones) y actualiza el Feature Store en <5 segundos. Dead-letter queue para eventos inválidos.

### Feature Store (`lib/constructs/feature-store.ts`)

DynamoDB on-demand con 4 categorías de features: demográficos, productos, comportamiento y sesión. Latencia de lectura <50ms. TTL para features temporales de sesión.

### Scoring Platform (`lib/constructs/scoring-platform.ts`)

SageMaker Endpoint para inferencia en tiempo real (<100ms). Model Registry para versionado. Training Job para reentrenamiento diario.

### Decision Engine (`lib/constructs/decision-engine.ts`)

API Gateway + Lambda con Provisioned Concurrency. Orquesta la consulta al Feature Store, el scoring ML y la verificación de reglas de frecuencia. Respuesta total <300ms.

### Frequency Service (`lib/constructs/frequency-service.ts`)

DynamoDB con contadores por cliente/categoría/período. TTL automático para reset de períodos. Reglas configurables sin reinicio del servicio.

### Campaign Management (`lib/constructs/campaign-management.ts`)

CRUD de campañas con gestión de ciclo de vida (draft → active → paused → completed). Activación/desactivación automática por fechas.

### Retraining Pipeline (`lib/constructs/retraining-pipeline.ts`)

Step Functions orquestado por EventBridge (cron diario). Extrae datos → entrena → evalúa → promueve (solo si mejora AUC). Alertas en caso de fallo.

### Interactions (`lib/constructs/interactions.ts`)

Registro de interacciones cliente-oferta (impresión, clic, conversión, descarte). Alimenta el reentrenamiento y las métricas de negocio.

### Observabilidad (`lib/constructs/observability.ts`)

CloudWatch metrics, logs estructurados y alarmas. Monitoreo de latencia (p50, p95, p99), throughput, error rate. QuickSight dashboards para métricas de negocio.

---

## Testing

### Unit Tests (CDK Assertions)

Verifican que el template CloudFormation generado contiene los recursos esperados con la configuración correcta:

```bash
npm test
```

```typescript
// Ejemplo: verificar que DynamoDB usa on-demand billing
template.hasResourceProperties('AWS::DynamoDB::Table', {
  BillingMode: 'PAY_PER_REQUEST',
  PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true }
});
```

### Service Unit Tests

Tests de la lógica de negocio con mocks de servicios AWS:

- `test/services/frequency-service.test.ts` — Verificación de límites
- `test/services/scoring-service.test.ts` — Scoring y fallbacks
- `test/services/campaign-manager.test.ts` — CRUD y ciclo de vida
- `test/handlers/decision-engine.test.ts` — Orquestación de decisión

### Property-Based Tests (fast-check)

Tests basados en propiedades que validan invariantes del sistema con entradas generadas aleatoriamente (100+ iteraciones por propiedad):

- **P1**: Eventos inválidos siempre van a DLQ
- **P2**: Scores siempre en rango [0, 1]
- **P3**: Se selecciona la campaña con mayor score elegible
- **P4**: Límites de frecuencia se aplican correctamente
- **P5**: Intervalo mínimo se respeta
- **P6**: Categorías son independientes entre sí

---

## Supuestos de Escala

| Métrica | Objetivo | Justificación del diseño |
|---------|----------|--------------------------|
| **4 millones** de clientes | Base total elegible | DynamoDB on-demand escala sin límite práctico de ítems |
| **< 300 ms** latencia E2E | Experiencia de usuario en canal digital | Lambda + Provisioned Concurrency + DynamoDB single-digit ms |
| **+50 campañas** simultáneas | Operación de marketing multiproducto | Evaluación paralela con scoring batch en SageMaker |
| **Reentrenamiento diario** | Adaptación a cambios de comportamiento | Step Functions + EventBridge cron + Model Registry |

---

## Equipo

| Rol | Responsabilidad |
|-----|-----------------|
| **Product Owner** | Define el problema, valida alcance y prioriza las historias de usuario |
| **Arquitecto de Datos** | Diseña la solución, selecciona el stack y define el diagrama de arquitectura |
| **Data / ML Engineer** | Construye specs, historias de usuario e IaC en AWS CDK |
| **Presentador** | Comunica la solución en el HTML ejecutivo final |

---

## Licencia

MIT License

Copyright (c) 2025 NTT DATA

Se concede permiso, libre de cargos, a cualquier persona que obtenga una copia de este software y de los archivos de documentación asociados, para utilizar el software sin restricción, incluyendo sin limitación los derechos a usar, copiar, modificar, fusionar, publicar, distribuir, sublicenciar y/o vender copias del software.
