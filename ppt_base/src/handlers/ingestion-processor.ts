/**
 * Ingestion Processor Lambda Handler
 *
 * Processes Kinesis Data Stream records containing client behavior events.
 * For each record:
 * - Decodes base64 payload
 * - Validates against ClientEvent schema
 * - If valid: updates Feature Store (DynamoDB) + archives raw event to S3
 * - If invalid: sends to Dead-Letter Queue (SQS)
 *
 * Implements retry logic with exponential backoff for DynamoDB writes.
 *
 * Requirements: 1.1, 1.2, 1.4
 */

import { DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { ClientEvent } from '../../lib/types';

// --- Types ---

/**
 * Kinesis Stream Event as received by the Lambda handler.
 */
export interface KinesisStreamEvent {
  Records: KinesisStreamRecord[];
}

export interface KinesisStreamRecord {
  kinesis: {
    data: string; // base64-encoded payload
    sequenceNumber: string;
    partitionKey: string;
    approximateArrivalTimestamp: number;
  };
  eventSource: string;
  eventSourceARN: string;
  eventID: string;
  invokeIdentityArn: string;
  eventName: string;
  eventVersion: string;
  awsRegion: string;
}

// --- Configuration ---

const FEATURE_STORE_TABLE_NAME = process.env.FEATURE_STORE_TABLE_NAME || '';
const DLQ_URL = process.env.DLQ_URL || '';
const RAW_EVENTS_BUCKET = process.env.RAW_EVENTS_BUCKET || '';

const RETRY_BASE_MS = 100;
const MAX_RETRIES = 3;

// --- AWS SDK Clients ---

const dynamoClient = new DynamoDBClient({});
const sqsClient = new SQSClient({});
const s3Client = new S3Client({});

// --- Validation ---

const VALID_EVENT_TYPES: ClientEvent['eventType'][] = [
  'navigation',
  'transaction',
  'interaction',
  'session_start',
  'session_end',
];

const VALID_CHANNELS: ClientEvent['channel'][] = ['mobile_app', 'web'];

/**
 * Validates that a payload conforms to the ClientEvent schema.
 * Performs strict type checks on all required fields.
 */
export function validateEvent(payload: unknown): payload is ClientEvent {
  if (payload === null || payload === undefined || typeof payload !== 'object') {
    return false;
  }

  const event = payload as Record<string, unknown>;

  // Check required fields exist and have correct types
  if (typeof event.eventId !== 'string' || event.eventId.length === 0) {
    return false;
  }

  if (typeof event.clientId !== 'string' || event.clientId.length === 0) {
    return false;
  }

  if (typeof event.eventType !== 'string' || !VALID_EVENT_TYPES.includes(event.eventType as ClientEvent['eventType'])) {
    return false;
  }

  if (typeof event.timestamp !== 'string' || !isValidISO8601(event.timestamp)) {
    return false;
  }

  if (typeof event.channel !== 'string' || !VALID_CHANNELS.includes(event.channel as ClientEvent['channel'])) {
    return false;
  }

  if (event.payload === null || event.payload === undefined || typeof event.payload !== 'object' || Array.isArray(event.payload)) {
    return false;
  }

  return true;
}

/**
 * Basic ISO 8601 date string validation.
 */
function isValidISO8601(value: string): boolean {
  const date = new Date(value);
  return !isNaN(date.getTime());
}

// --- Retry Logic ---

/**
 * Executes an async operation with exponential backoff retry.
 * Base delay: 100ms, max retries: 3.
 */
export async function withRetry<T>(
  operation: () => Promise<T>,
  maxRetries: number = MAX_RETRIES,
  baseDelayMs: number = RETRY_BASE_MS,
): Promise<T> {
  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));

      if (attempt < maxRetries) {
        const delay = baseDelayMs * Math.pow(2, attempt);
        await sleep(delay);
      }
    }
  }

  throw lastError;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// --- Core Operations ---

/**
 * Updates the Feature Store (DynamoDB) with event data.
 * Maps the event to the behavior feature category and updates the client's profile.
 */
async function updateFeatureStore(event: ClientEvent): Promise<void> {
  const now = new Date().toISOString();

  const command = new UpdateItemCommand({
    TableName: FEATURE_STORE_TABLE_NAME,
    Key: {
      clientId: { S: event.clientId },
      featureCategory: { S: 'behavior' },
    },
    UpdateExpression: 'SET #features.#eventType = :eventData, #lastUpdated = :now',
    ExpressionAttributeNames: {
      '#features': 'features',
      '#eventType': `last_${event.eventType}`,
      '#lastUpdated': 'lastUpdated',
    },
    ExpressionAttributeValues: {
      ':eventData': { S: JSON.stringify({ timestamp: event.timestamp, channel: event.channel, payload: event.payload }) },
      ':now': { S: now },
    },
  });

  await withRetry(() => dynamoClient.send(command));
}

/**
 * Archives a raw event to S3 for data lake storage.
 * Stores under: raw/events/year=YYYY/month=MM/day=DD/{eventId}.json
 */
async function archiveToS3(event: ClientEvent): Promise<void> {
  const eventDate = new Date(event.timestamp);
  const year = eventDate.getUTCFullYear();
  const month = String(eventDate.getUTCMonth() + 1).padStart(2, '0');
  const day = String(eventDate.getUTCDate()).padStart(2, '0');

  const key = `raw/events/year=${year}/month=${month}/day=${day}/${event.eventId}.json`;

  const command = new PutObjectCommand({
    Bucket: RAW_EVENTS_BUCKET,
    Key: key,
    Body: JSON.stringify(event),
    ContentType: 'application/json',
  });

  await s3Client.send(command);
}

/**
 * Sends an invalid event to the Dead-Letter Queue.
 */
async function sendToDLQ(rawPayload: string, reason: string): Promise<void> {
  const command = new SendMessageCommand({
    QueueUrl: DLQ_URL,
    MessageBody: JSON.stringify({
      rawPayload,
      reason,
      timestamp: new Date().toISOString(),
    }),
  });

  await sqsClient.send(command);
}

// --- Lambda Handler ---

/**
 * Lambda handler that processes Kinesis Data Stream records.
 *
 * For each record in the batch:
 * 1. Decodes the base64 payload
 * 2. Validates against the ClientEvent schema
 * 3. If valid → updates Feature Store + archives to S3
 * 4. If invalid → routes to DLQ
 *
 * Processing continues for all records regardless of individual failures.
 */
export async function handler(event: KinesisStreamEvent): Promise<void> {
  const results = await Promise.allSettled(
    event.Records.map((record) => processRecord(record)),
  );

  // Log summary for observability
  const failures = results.filter((r) => r.status === 'rejected');
  if (failures.length > 0) {
    console.error(`[IngestionProcessor] ${failures.length}/${event.Records.length} records failed processing`);
  }
}

/**
 * Processes a single Kinesis record.
 */
async function processRecord(record: KinesisStreamRecord): Promise<void> {
  const rawPayload = Buffer.from(record.kinesis.data, 'base64').toString('utf-8');

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPayload);
  } catch {
    await sendToDLQ(rawPayload, 'Invalid JSON payload');
    return;
  }

  if (!validateEvent(parsed)) {
    await sendToDLQ(rawPayload, 'Event does not conform to ClientEvent schema');
    return;
  }

  // Valid event: update Feature Store and archive to S3
  await updateFeatureStore(parsed);
  await archiveToS3(parsed);
}
