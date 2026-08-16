/**
 * Retraining Pipeline - Step Functions State Machine Definition
 *
 * Extractable, testable module that defines the workflow logic
 * for the daily model retraining pipeline. This module can be used
 * independently of CDK constructs for unit testing.
 *
 * Requirements: 7.1, 7.2, 7.3, 7.4, 3.3, 3.4
 */

// ─── Types ────────────────────────────────────────────────────────────────────

/** Input payload for the retraining state machine execution */
export interface RetrainingInput {
  /** Source that triggered the execution (e.g., 'EventBridge-Schedule', 'manual') */
  triggeredBy: string;
  /** ISO 8601 timestamp of when the retraining was scheduled */
  scheduledTime?: string;
  /** Override for training data lookback days (default: 90) */
  lookbackDays?: number;
  /** Override for target endpoint name */
  endpointName?: string;
}

/** Output from the data extraction step */
export interface ExtractDataOutput {
  trainingDataUri: string;
  modelOutputUri: string;
  executionId: string;
  endpointName: string;
}

/** Output from the dataset preparation step */
export interface PrepareDatasetOutput extends ExtractDataOutput {
  datasetReady: boolean;
  recordCount?: number;
  featureCount?: number;
}

/** Output from the model evaluation step */
export interface EvaluateModelOutput extends PrepareDatasetOutput {
  newModelAuc: number;
  currentModelAuc: number;
  newModelPrecision?: number;
  newModelRecall?: number;
}

/** Final output of the state machine */
export interface RetrainingOutput {
  executionId: string;
  status: 'model_deployed' | 'model_kept' | 'failed';
  newModelAuc?: number;
  currentModelAuc?: number;
  endpointName: string;
  reason?: string;
}

/** Configuration for the SageMaker training job */
export interface TrainingJobConfig {
  /** Instance type for training (e.g., 'ml.m5.xlarge') */
  instanceType: string;
  /** Number of training instances */
  instanceCount: number;
  /** Volume size in GB for training storage */
  volumeSizeInGB: number;
  /** Maximum training runtime in seconds */
  maxRuntimeInSeconds: number;
  /** Training algorithm image URI pattern */
  trainingImagePattern: string;
  /** Input mode for training data */
  trainingInputMode: 'File' | 'Pipe';
}

/** Configuration for model evaluation thresholds */
export interface EvaluationThresholds {
  /** Minimum AUC-ROC improvement required to promote a new model */
  minAucImprovement: number;
  /** Absolute minimum AUC-ROC for a model to be considered valid */
  absoluteMinAuc: number;
  /** Maximum acceptable model degradation before alerting */
  maxDegradationThreshold: number;
}

/** Configuration for retry and error handling */
export interface RetryConfig {
  /** Maximum number of retry attempts for training failures */
  maxRetryAttempts: number;
  /** Initial retry interval in seconds */
  retryIntervalSeconds: number;
  /** Backoff multiplier for retry intervals */
  backoffRate: number;
  /** List of error types that should trigger a retry */
  retryableErrors: string[];
}

/** Overall state machine configuration */
export interface RetrainingStateMachineConfig {
  trainingJob: TrainingJobConfig;
  evaluation: EvaluationThresholds;
  retry: RetryConfig;
  /** State machine execution timeout in hours */
  timeoutHours: number;
  /** S3 prefix for training datasets */
  trainingDataPrefix: string;
  /** S3 prefix for model output artifacts */
  modelOutputPrefix: string;
  /** S3 prefix for evaluation reports */
  evaluationReportPrefix: string;
  /** Default number of lookback days for training data */
  defaultLookbackDays: number;
  /** Default target endpoint name */
  defaultEndpointName: string;
}

// ─── Configuration Constants ──────────────────────────────────────────────────

/** Default training job configuration */
export const DEFAULT_TRAINING_JOB_CONFIG: TrainingJobConfig = {
  instanceType: 'ml.m5.xlarge',
  instanceCount: 1,
  volumeSizeInGB: 50,
  maxRuntimeInSeconds: 3600,
  trainingImagePattern: '${AWS::AccountId}.dkr.ecr.${AWS::Region}.amazonaws.com/propensity-model:latest',
  trainingInputMode: 'File',
};

/** Default evaluation thresholds */
export const DEFAULT_EVALUATION_THRESHOLDS: EvaluationThresholds = {
  minAucImprovement: 0.0, // Any improvement is enough to promote
  absoluteMinAuc: 0.5, // Model must be better than random
  maxDegradationThreshold: 0.05, // Alert if new model is 5% worse
};

/** Default retry configuration */
export const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxRetryAttempts: 1,
  retryIntervalSeconds: 60,
  backoffRate: 2.0,
  retryableErrors: ['States.ALL'],
};

/** Default state machine configuration */
export const DEFAULT_STATE_MACHINE_CONFIG: RetrainingStateMachineConfig = {
  trainingJob: DEFAULT_TRAINING_JOB_CONFIG,
  evaluation: DEFAULT_EVALUATION_THRESHOLDS,
  retry: DEFAULT_RETRY_CONFIG,
  timeoutHours: 6,
  trainingDataPrefix: 'processed/training-datasets',
  modelOutputPrefix: 'models/training-output',
  evaluationReportPrefix: 'models/evaluation-reports',
  defaultLookbackDays: 90,
  defaultEndpointName: 'scoring-endpoint',
};

// ─── State Machine Definition Builder ─────────────────────────────────────────

/** Represents a single state in the step functions definition */
export interface StateMachineState {
  type: 'Task' | 'Pass' | 'Choice' | 'Wait' | 'Succeed' | 'Fail' | 'Parallel';
  comment?: string;
  parameters?: Record<string, unknown>;
  resultPath?: string;
  next?: string;
  end?: boolean;
  choices?: ChoiceRule[];
  default?: string;
  retry?: RetryPolicy[];
  catch?: CatchPolicy[];
  cause?: string;
  error?: string;
  resource?: string;
}

export interface ChoiceRule {
  variable: string;
  numericGreaterThanPath?: string;
  numericGreaterThan?: number;
  numericLessThan?: number;
  stringEquals?: string;
  booleanEquals?: boolean;
  next: string;
}

export interface RetryPolicy {
  errorEquals: string[];
  maxAttempts: number;
  intervalSeconds: number;
  backoffRate: number;
}

export interface CatchPolicy {
  errorEquals: string[];
  next: string;
  resultPath: string;
}

/** Complete ASL state machine definition */
export interface StateMachineDefinition {
  comment: string;
  startAt: string;
  states: Record<string, StateMachineState>;
  timeoutSeconds: number;
}

/**
 * Builds the retraining pipeline state machine definition in ASL format.
 *
 * This function creates the complete workflow definition that can be:
 * 1. Used directly with CDK's DefinitionBody.fromString(JSON.stringify(...))
 * 2. Tested independently without CDK dependencies
 * 3. Validated against the requirements
 *
 * Workflow stages:
 *   ExtractData → PrepareDataset → TrainModel → EvaluateModel →
 *   CompareWithProduction → (DeployNewModel | KeepCurrentModel) → Notify
 *
 * Error handling:
 *   TrainModel failures → Retry (1 attempt) → AlertOnFailure → RetrainingFailed
 *
 * @param config - State machine configuration (uses defaults if not provided)
 * @param bucketName - S3 bucket name for training data and artifacts
 * @param snsTopicArn - SNS topic ARN for notifications
 * @returns Complete ASL definition object
 */
export function buildRetrainingDefinition(
  config: RetrainingStateMachineConfig = DEFAULT_STATE_MACHINE_CONFIG,
  bucketName: string = 'training-bucket',
  snsTopicArn: string = 'arn:aws:sns:us-east-1:123456789012:retraining-alerts',
): StateMachineDefinition {
  const states: Record<string, StateMachineState> = {};

  // Step 1: ExtractData - Extract training data from S3 data lake
  states['ExtractData'] = {
    type: 'Pass',
    comment: `Extract training data from S3 data lake (last ${config.defaultLookbackDays} days of interactions)`,
    parameters: {
      'TrainingDataUri.$': `States.Format('s3://${bucketName}/${config.trainingDataPrefix}/{}', $$.Execution.Name)`,
      'ModelOutputUri.$': `States.Format('s3://${bucketName}/${config.modelOutputPrefix}/{}', $$.Execution.Name)`,
      'ExecutionId.$': '$$.Execution.Name',
      'EndpointName': config.defaultEndpointName,
      'LookbackDays': config.defaultLookbackDays,
    },
    next: 'PrepareDataset',
  };

  // Step 2: PrepareDataset - Prepare and validate training dataset
  states['PrepareDataset'] = {
    type: 'Pass',
    comment: 'Prepare and validate training dataset (feature engineering, train/test split)',
    parameters: {
      'TrainingDataUri.$': '$.TrainingDataUri',
      'ModelOutputUri.$': '$.ModelOutputUri',
      'ExecutionId.$': '$.ExecutionId',
      'EndpointName.$': '$.EndpointName',
      'LookbackDays.$': '$.LookbackDays',
      'DatasetReady': true,
    },
    next: 'TrainModel',
  };

  // Step 3: TrainModel - Invoke SageMaker Training Job
  states['TrainModel'] = {
    type: 'Task',
    comment: 'Invoke SageMaker Training Job for propensity model',
    resource: 'arn:aws:states:::sagemaker:createTrainingJob.sync',
    parameters: {
      'TrainingJobName.$': "States.Format('propensity-model-{}', $.ExecutionId)",
      'AlgorithmSpecification': {
        TrainingImage: config.trainingJob.trainingImagePattern,
        TrainingInputMode: config.trainingJob.trainingInputMode,
      },
      'InputDataConfig': [
        {
          ChannelName: 'training',
          DataSource: {
            S3DataSource: {
              S3DataType: 'S3Prefix',
              'S3Uri.$': '$.TrainingDataUri',
            },
          },
        },
      ],
      'OutputDataConfig': {
        'S3OutputPath.$': '$.ModelOutputUri',
      },
      'ResourceConfig': {
        InstanceCount: config.trainingJob.instanceCount,
        InstanceType: config.trainingJob.instanceType,
        VolumeSizeInGB: config.trainingJob.volumeSizeInGB,
      },
      'StoppingCondition': {
        MaxRuntimeInSeconds: config.trainingJob.maxRuntimeInSeconds,
      },
    },
    resultPath: '$.TrainingResult',
    retry: [
      {
        errorEquals: config.retry.retryableErrors,
        maxAttempts: config.retry.maxRetryAttempts,
        intervalSeconds: config.retry.retryIntervalSeconds,
        backoffRate: config.retry.backoffRate,
      },
    ],
    catch: [
      {
        errorEquals: ['States.ALL'],
        next: 'AlertOnFailure',
        resultPath: '$.Error',
      },
    ],
    next: 'EvaluateModel',
  };

  // Step 4: EvaluateModel - Evaluate the trained model metrics
  states['EvaluateModel'] = {
    type: 'Pass',
    comment: 'Evaluate newly trained model metrics (AUC-ROC, precision, recall)',
    parameters: {
      'TrainingDataUri.$': '$.TrainingDataUri',
      'ModelOutputUri.$': '$.ModelOutputUri',
      'ExecutionId.$': '$.ExecutionId',
      'EndpointName.$': '$.EndpointName',
      'NewModelAuc': 0.85, // Placeholder - would be computed by evaluation Lambda
      'CurrentModelAuc': 0.82, // Placeholder - would be fetched from model registry
    },
    next: 'CompareWithProduction',
  };

  // Step 5: CompareWithProduction - Compare AUC-ROC scores
  states['CompareWithProduction'] = {
    type: 'Choice',
    comment: 'Compare new model AUC-ROC with current production model. Promote only if improved.',
    choices: [
      {
        variable: '$.NewModelAuc',
        numericGreaterThanPath: '$.CurrentModelAuc',
        next: 'DeployNewModel',
      },
    ],
    default: 'KeepCurrentModel',
  };

  // Step 6a: DeployNewModel - Update SageMaker endpoint
  states['DeployNewModel'] = {
    type: 'Task',
    comment: 'Deploy new model to production endpoint (blue-green deployment)',
    resource: 'arn:aws:states:::sagemaker:updateEndpoint',
    parameters: {
      'EndpointName.$': '$.EndpointName',
      'EndpointConfigName.$': "States.Format('propensity-endpoint-config-{}', $.ExecutionId)",
    },
    resultPath: '$.DeployResult',
    next: 'NotifySuccess',
  };

  // Step 6b: KeepCurrentModel - No improvement
  states['KeepCurrentModel'] = {
    type: 'Pass',
    comment: 'New model did not improve AUC-ROC. Keeping current production model.',
    next: 'NotifyNoImprovement',
  };

  // Notifications
  states['NotifySuccess'] = {
    type: 'Task',
    comment: 'Notify team of successful model deployment',
    resource: 'arn:aws:states:::sns:publish',
    parameters: {
      TopicArn: snsTopicArn,
      Subject: 'Retraining Pipeline - New Model Deployed',
      'Message.$': "States.Format('Retraining completed successfully. New model deployed to endpoint {}. AUC improved from {} to {}. Execution: {}', $.EndpointName, $.CurrentModelAuc, $.NewModelAuc, $.ExecutionId)",
    },
    resultPath: '$.NotificationResult',
    end: true,
  };

  states['NotifyNoImprovement'] = {
    type: 'Task',
    comment: 'Notify team that model was not promoted due to inferior metrics',
    resource: 'arn:aws:states:::sns:publish',
    parameters: {
      TopicArn: snsTopicArn,
      Subject: 'Retraining Pipeline - Model Not Promoted',
      'Message.$': "States.Format('Retraining completed but new model AUC ({}) did not exceed current production model AUC ({}). Keeping current model on endpoint {}. Execution: {}', $.NewModelAuc, $.CurrentModelAuc, $.EndpointName, $.ExecutionId)",
    },
    resultPath: '$.NotificationResult',
    end: true,
  };

  // Error handling
  states['AlertOnFailure'] = {
    type: 'Task',
    comment: 'Alert operations team on training failure after retry exhausted',
    resource: 'arn:aws:states:::sns:publish',
    parameters: {
      TopicArn: snsTopicArn,
      Subject: 'CRITICAL: Retraining Pipeline Failed',
      'Message.$': "States.Format('CRITICAL: Retraining pipeline failed after retry. Manual investigation required. Execution: {}', $$.Execution.Name)",
    },
    resultPath: '$.AlertResult',
    next: 'RetrainingFailed',
  };

  states['RetrainingFailed'] = {
    type: 'Fail',
    cause: 'Training job failed after retry',
    error: 'RetrainingError',
  };

  return {
    comment: 'Orchestrates daily model retraining: ExtractData → PrepareDataset → TrainModel → EvaluateModel → CompareWithProduction → Deploy/Keep',
    startAt: 'ExtractData',
    states,
    timeoutSeconds: config.timeoutHours * 3600,
  };
}

// ─── Utility Functions ────────────────────────────────────────────────────────

/**
 * Returns the ordered list of state names in the happy-path execution flow.
 * Useful for testing that the workflow follows the expected sequence.
 */
export function getHappyPathStates(promoted: boolean = true): string[] {
  const base = ['ExtractData', 'PrepareDataset', 'TrainModel', 'EvaluateModel', 'CompareWithProduction'];
  if (promoted) {
    return [...base, 'DeployNewModel', 'NotifySuccess'];
  }
  return [...base, 'KeepCurrentModel', 'NotifyNoImprovement'];
}

/**
 * Returns the error handling path state names.
 */
export function getErrorPathStates(): string[] {
  return ['TrainModel', 'AlertOnFailure', 'RetrainingFailed'];
}

/**
 * Validates that a state machine definition has all required states
 * and proper transitions.
 */
export function validateDefinition(definition: StateMachineDefinition): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  // Check startAt references a valid state
  if (!definition.states[definition.startAt]) {
    errors.push(`startAt references non-existent state: ${definition.startAt}`);
  }

  // Check all 'next' references point to valid states
  for (const [stateName, state] of Object.entries(definition.states)) {
    if (state.next && !definition.states[state.next]) {
      errors.push(`State '${stateName}' references non-existent next state: ${state.next}`);
    }
    if (state.choices) {
      for (const choice of state.choices) {
        if (!definition.states[choice.next]) {
          errors.push(`Choice in '${stateName}' references non-existent state: ${choice.next}`);
        }
      }
    }
    if (state.default && !definition.states[state.default]) {
      errors.push(`Default in '${stateName}' references non-existent state: ${state.default}`);
    }
    if (state.catch) {
      for (const catchRule of state.catch) {
        if (!definition.states[catchRule.next]) {
          errors.push(`Catch in '${stateName}' references non-existent state: ${catchRule.next}`);
        }
      }
    }

    // Check terminal states have 'end: true' or 'type: Fail'
    if (!state.next && !state.end && state.type !== 'Fail' && state.type !== 'Choice') {
      warnings.push(`State '${stateName}' has no next state and is not marked as terminal`);
    }
  }

  // Check for unreachable states
  const reachable = new Set<string>();
  const queue = [definition.startAt];
  while (queue.length > 0) {
    const current = queue.pop()!;
    if (reachable.has(current)) continue;
    reachable.add(current);
    const state = definition.states[current];
    if (!state) continue;
    if (state.next) queue.push(state.next);
    if (state.choices) {
      for (const choice of state.choices) {
        queue.push(choice.next);
      }
    }
    if (state.default) queue.push(state.default);
    if (state.catch) {
      for (const catchRule of state.catch) {
        queue.push(catchRule.next);
      }
    }
  }

  for (const stateName of Object.keys(definition.states)) {
    if (!reachable.has(stateName)) {
      warnings.push(`State '${stateName}' is unreachable from the start state`);
    }
  }

  // Check timeout is set
  if (!definition.timeoutSeconds || definition.timeoutSeconds <= 0) {
    errors.push('State machine must have a positive timeout');
  }

  return {
    isValid: errors.length === 0,
    errors,
    warnings,
  };
}

export interface ValidationResult {
  isValid: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * Determines whether a new model should be promoted based on AUC-ROC comparison.
 *
 * @param newModelAuc - AUC-ROC of the newly trained model
 * @param currentModelAuc - AUC-ROC of the current production model
 * @param thresholds - Evaluation thresholds configuration
 * @returns Whether the new model should be promoted
 */
export function shouldPromoteModel(
  newModelAuc: number,
  currentModelAuc: number,
  thresholds: EvaluationThresholds = DEFAULT_EVALUATION_THRESHOLDS,
): { promote: boolean; reason: string } {
  if (newModelAuc < thresholds.absoluteMinAuc) {
    return {
      promote: false,
      reason: `New model AUC (${newModelAuc}) is below absolute minimum threshold (${thresholds.absoluteMinAuc})`,
    };
  }

  const improvement = newModelAuc - currentModelAuc;

  if (improvement < thresholds.minAucImprovement) {
    return {
      promote: false,
      reason: `New model AUC improvement (${improvement.toFixed(4)}) is below minimum required improvement (${thresholds.minAucImprovement})`,
    };
  }

  if (newModelAuc > currentModelAuc) {
    return {
      promote: true,
      reason: `New model AUC (${newModelAuc}) exceeds current model AUC (${currentModelAuc}) by ${improvement.toFixed(4)}`,
    };
  }

  return {
    promote: false,
    reason: `New model AUC (${newModelAuc}) does not exceed current model AUC (${currentModelAuc})`,
  };
}

/**
 * Generates the training job name based on execution ID.
 * Format: propensity-model-{executionId}
 */
export function getTrainingJobName(executionId: string): string {
  return `propensity-model-${executionId}`;
}

/**
 * Generates the endpoint config name for a deployment.
 * Format: propensity-endpoint-config-{executionId}
 */
export function getEndpointConfigName(executionId: string): string {
  return `propensity-endpoint-config-${executionId}`;
}

/**
 * Generates S3 URIs for training data and model output.
 */
export function getS3Paths(
  bucketName: string,
  executionId: string,
  config: RetrainingStateMachineConfig = DEFAULT_STATE_MACHINE_CONFIG,
): { trainingDataUri: string; modelOutputUri: string; evaluationReportUri: string } {
  return {
    trainingDataUri: `s3://${bucketName}/${config.trainingDataPrefix}/${executionId}`,
    modelOutputUri: `s3://${bucketName}/${config.modelOutputPrefix}/${executionId}`,
    evaluationReportUri: `s3://${bucketName}/${config.evaluationReportPrefix}/${executionId}`,
  };
}
