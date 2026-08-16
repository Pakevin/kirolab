# Requirements Document

## Introduction

Motor de campañas personalizadas para un banco que necesita entregar la oferta más relevante a cada cliente en el momento justo, dentro de sus canales digitales (app móvil y web). Actualmente las campañas se lanzan de forma masiva y genérica, resultando en bajas tasas de conversión. Este motor de decisión calculará la mejor oferta en tiempo real combinando datos de comportamiento, productos contratados y contexto del cliente, aplicando reglas de frecuencia para evitar sobreexposición y midiendo el impacto de cada recomendación para retroalimentar el modelo de ML.

**Fuera de alcance:** No se espera integrar canales de campaña reales (push notifications, email, SMS). El foco es la arquitectura del motor de decisión y su pipeline de datos.

**Supuestos de escala:**
- 4 millones de clientes elegibles para campañas
- Latencia de recomendación inferior a 300 ms
- Más de 50 campañas activas simultáneas
- Reentrenamiento diario del modelo de ML

## Glossary

- **Motor_de_Decision**: Componente central que evalúa el perfil de un cliente contra las campañas activas y selecciona la oferta óptima en tiempo real.
- **Cliente**: Usuario del banco con al menos un producto financiero contratado, elegible para recibir ofertas personalizadas.
- **Campaña**: Configuración de una oferta comercial que incluye segmento objetivo, reglas de elegibilidad, prioridad, período de vigencia y contenido creativo.
- **Oferta**: Recomendación específica presentada a un cliente como resultado de la evaluación del Motor_de_Decision.
- **Feature_Store**: Almacén de características precalculadas del cliente (comportamiento, productos, contexto) optimizado para consultas de baja latencia.
- **Modelo_de_Scoring**: Modelo de ML que asigna un score de propensión a cada par cliente-campaña para predecir la probabilidad de conversión.
- **Reglas_de_Frecuencia**: Conjunto de restricciones que limitan la cantidad de ofertas que un cliente puede recibir en un período de tiempo determinado para evitar sobreexposición.
- **Pipeline_de_Datos**: Flujo automatizado que ingesta, transforma y consolida datos de múltiples fuentes hacia el Feature_Store.
- **Evento_de_Interaccion**: Registro de la acción del cliente ante una oferta presentada (vista, clic, conversión, descarte).
- **Canal_Digital**: Punto de contacto donde se presenta la oferta al cliente (aplicación móvil o sitio web del banco).
- **Reentrenamiento**: Proceso diario de actualización del Modelo_de_Scoring con nuevos datos de interacciones y conversiones.
- **Score_de_Propension**: Valor numérico entre 0 y 1 que representa la probabilidad estimada de que un cliente convierta en una campaña específica.

## Requirements

### Requirement 1: Ingesta de datos en tiempo real

**User Story:** Como Data Engineer, quiero ingestar eventos de comportamiento del cliente en tiempo real, para alimentar el Feature_Store con datos actualizados que permitan decisiones precisas.

#### Acceptance Criteria

1. WHEN un evento de navegación o transacción del Cliente es generado en el Canal_Digital, THE Pipeline_de_Datos SHALL ingestar el evento y actualizar el Feature_Store en un tiempo máximo de 5 segundos.
2. WHEN el Pipeline_de_Datos recibe un evento con formato inválido, THE Pipeline_de_Datos SHALL registrar el evento en una cola de errores (dead-letter queue) sin interrumpir el flujo principal.
3. THE Pipeline_de_Datos SHALL soportar la ingesta concurrente de al menos 10,000 eventos por segundo durante picos de tráfico.
4. WHEN el Pipeline_de_Datos experimenta una falla en un componente de procesamiento, THE Pipeline_de_Datos SHALL reintentar el procesamiento del evento hasta 3 veces antes de enviarlo a la cola de errores.

### Requirement 2: Feature Store de baja latencia

**User Story:** Como Arquitecto de Datos, quiero un Feature_Store optimizado para consultas de baja latencia, para que el Motor_de_Decision pueda obtener el perfil del cliente en tiempo real.

#### Acceptance Criteria

1. WHEN el Motor_de_Decision consulta el perfil de un Cliente, THE Feature_Store SHALL retornar las características del Cliente en un tiempo máximo de 50 ms.
2. THE Feature_Store SHALL almacenar al menos las siguientes categorías de características por Cliente: datos demográficos, productos contratados, comportamiento reciente (últimos 30 días), y contexto de sesión actual.
3. WHEN el Pipeline_de_Datos actualiza una característica del Cliente, THE Feature_Store SHALL reflejar el nuevo valor en un máximo de 5 segundos.
4. THE Feature_Store SHALL mantener disponibilidad de al menos 99.9% medida en ventanas mensuales.

### Requirement 3: Modelo de scoring de propensión

**User Story:** Como Data Scientist, quiero un Modelo_de_Scoring que calcule la propensión de cada cliente a convertir en cada campaña, para maximizar la relevancia de las ofertas entregadas.

#### Acceptance Criteria

1. WHEN el Motor_de_Decision solicita scores para un Cliente, THE Modelo_de_Scoring SHALL calcular el Score_de_Propension para todas las Campañas activas elegibles en un tiempo máximo de 100 ms.
2. THE Modelo_de_Scoring SHALL generar un Score_de_Propension como valor numérico entre 0 y 1 para cada par Cliente-Campaña evaluado.
3. WHEN se ejecuta el proceso de Reentrenamiento diario, THE Modelo_de_Scoring SHALL incorporar los Eventos_de_Interaccion de las últimas 24 horas en el nuevo modelo entrenado.
4. WHEN el Reentrenamiento genera un modelo con métricas de rendimiento (AUC-ROC) inferiores al modelo en producción, THE Modelo_de_Scoring SHALL mantener el modelo anterior activo y generar una alerta al equipo de Data Science.

### Requirement 4: Motor de decisión en tiempo real

**User Story:** Como Product Owner, quiero un Motor_de_Decision que seleccione la mejor oferta para cada cliente en tiempo real, para incrementar la tasa de conversión de las campañas del banco.

#### Acceptance Criteria

1. WHEN un Cliente accede al Canal_Digital y se solicita una recomendación, THE Motor_de_Decision SHALL seleccionar y retornar la Oferta óptima en un tiempo total máximo de 300 ms (incluyendo consulta al Feature_Store y al Modelo_de_Scoring).
2. THE Motor_de_Decision SHALL evaluar todas las Campañas activas (más de 50 simultáneas) y seleccionar la de mayor Score_de_Propension que cumpla las Reglas_de_Frecuencia del Cliente.
3. WHEN ninguna Campaña activa cumple las Reglas_de_Frecuencia o el Score_de_Propension mínimo configurado, THE Motor_de_Decision SHALL retornar una respuesta vacía indicando que no hay oferta disponible.
4. THE Motor_de_Decision SHALL soportar al menos 1,000 solicitudes de recomendación concurrentes sin degradar el tiempo de respuesta por encima de 300 ms.

### Requirement 5: Reglas de frecuencia y control de sobreexposición

**User Story:** Como Product Owner, quiero definir reglas de frecuencia entre campañas, para evitar sobreexponer al cliente y mejorar la experiencia de usuario.

#### Acceptance Criteria

1. THE Reglas_de_Frecuencia SHALL permitir configurar un número máximo de ofertas por Cliente por día, por semana y por mes.
2. THE Reglas_de_Frecuencia SHALL permitir configurar un intervalo mínimo de tiempo entre dos ofertas consecutivas presentadas al mismo Cliente.
3. WHEN un Cliente ha alcanzado el límite de ofertas configurado para el período actual, THE Motor_de_Decision SHALL excluir a ese Cliente de recibir nuevas ofertas hasta que el período se reinicie.
4. THE Reglas_de_Frecuencia SHALL permitir configurar límites diferenciados por categoría de Campaña (productos de crédito, seguros, inversiones).
5. WHEN se actualiza una Regla_de_Frecuencia, THE Motor_de_Decision SHALL aplicar la nueva regla en las siguientes solicitudes sin requerir reinicio del servicio.

### Requirement 6: Registro de interacciones y medición de impacto

**User Story:** Como Data Analyst, quiero registrar cada interacción del cliente con las ofertas presentadas, para medir el impacto de las recomendaciones y retroalimentar el modelo.

#### Acceptance Criteria

1. WHEN un Cliente interactúa con una Oferta presentada (vista, clic, conversión o descarte), THE Motor_de_Decision SHALL registrar el Evento_de_Interaccion con timestamp, identificador del Cliente, identificador de la Campaña y tipo de acción.
2. THE Pipeline_de_Datos SHALL consolidar los Eventos_de_Interaccion y calcular métricas de conversión por Campaña (tasa de clics, tasa de conversión) con una frecuencia máxima de 1 hora.
3. WHEN se solicitan métricas de impacto de una Campaña, THE Motor_de_Decision SHALL proporcionar: número de impresiones, clics, conversiones y tasa de conversión para el período consultado.
4. THE Pipeline_de_Datos SHALL alimentar los Eventos_de_Interaccion al proceso de Reentrenamiento diario del Modelo_de_Scoring.

### Requirement 7: Reentrenamiento diario del modelo

**User Story:** Como Data Scientist, quiero que el modelo se reentrene diariamente con datos frescos, para que las recomendaciones se adapten a cambios en el comportamiento de los clientes.

#### Acceptance Criteria

1. WHEN se alcanza la hora programada de Reentrenamiento (configurable), THE Pipeline_de_Datos SHALL iniciar automáticamente el proceso de reentrenamiento del Modelo_de_Scoring.
2. THE Pipeline_de_Datos SHALL utilizar al menos los Eventos_de_Interaccion de los últimos 90 días como dataset de entrenamiento para el Reentrenamiento.
3. WHEN el Reentrenamiento finaliza exitosamente y las métricas del nuevo modelo superan al modelo en producción, THE Pipeline_de_Datos SHALL promover el nuevo modelo a producción de forma automática (blue-green deployment).
4. IF el proceso de Reentrenamiento falla por timeout o error de infraestructura, THEN THE Pipeline_de_Datos SHALL reintentar el proceso una vez y, en caso de segunda falla, generar una alerta al equipo de operaciones sin afectar el modelo en producción.

### Requirement 8: Gestión de campañas

**User Story:** Como Product Owner, quiero gestionar el ciclo de vida de las campañas (crear, activar, pausar, finalizar), para controlar qué ofertas están disponibles para los clientes.

#### Acceptance Criteria

1. THE Motor_de_Decision SHALL permitir registrar una Campaña con los siguientes atributos: nombre, segmento objetivo, reglas de elegibilidad, prioridad, fecha de inicio, fecha de fin y contenido de la oferta.
2. WHEN una Campaña alcanza su fecha de inicio configurada, THE Motor_de_Decision SHALL activar la Campaña automáticamente y hacerla disponible para evaluación.
3. WHEN una Campaña alcanza su fecha de fin configurada, THE Motor_de_Decision SHALL desactivar la Campaña automáticamente y dejar de incluirla en las evaluaciones.
4. WHEN un operador pausa una Campaña activa, THE Motor_de_Decision SHALL excluir la Campaña de las evaluaciones en las siguientes solicitudes sin afectar las demás Campañas activas.
5. THE Motor_de_Decision SHALL soportar al menos 50 Campañas activas simultáneamente sin degradar el rendimiento de la recomendación.

### Requirement 9: Observabilidad y monitoreo del motor

**User Story:** Como Arquitecto de Datos, quiero monitorear la salud y rendimiento del Motor_de_Decision, para detectar degradaciones y asegurar la calidad del servicio.

#### Acceptance Criteria

1. THE Motor_de_Decision SHALL emitir métricas de latencia (p50, p95, p99) por cada solicitud de recomendación procesada.
2. THE Motor_de_Decision SHALL emitir métricas de throughput (solicitudes por segundo) y tasa de error (porcentaje de solicitudes fallidas).
3. WHEN la latencia p99 supera los 300 ms durante un período de 5 minutos consecutivos, THE Motor_de_Decision SHALL generar una alerta automática al equipo de operaciones.
4. WHEN la tasa de error supera el 1% durante un período de 5 minutos consecutivos, THE Motor_de_Decision SHALL generar una alerta automática al equipo de operaciones.
5. THE Motor_de_Decision SHALL registrar logs estructurados de cada decisión tomada, incluyendo: Cliente evaluado, Campañas consideradas, scores calculados y Oferta seleccionada.
