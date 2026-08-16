import {
  buildRetrainingDefinition,
  validateDefinition,
  shouldPromoteModel,
  getHappyPathStates,
  getErrorPathStates,
  getTrainingJobName,
  getEndpointConfigName,
  getS3Paths,
  DEFAULT_STATE_MACHINE_CONFIG,
  DEFAULT_TRAINING_JOB_CONFIG,
  DEFAULT_EVALUATION_THRESHOLDS,
  DEFAULT_RETRY_CONFIG,
  RetrainingStateMachineConfig,
  StateMachineDefinition,
} from '../../src/stepfunctions/retraining-definition';

describe('Retraining Pipeline - State Machine Definition', () => {
  let definition: StateMachineDefinition;

  beforeAll(() => {
    definition = buildRetrainingDefinition();
  });

  describe('buildRetrainingDefinition', () => {
    it('should produce a valid state machine definition', () => {
      const result = validateDefinition(definition);
      expect(result.isValid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it('should start at ExtractData state', () => {
      expect(definition.startAt).toBe('ExtractData');
    });

    it('should have all required states', () => {
      const requiredStates = [
        'ExtractData',
        'PrepareDataset',
        'TrainModel',
        'EvaluateModel',
        'CompareWithProduction',
        'DeployNewModel',
        'KeepCurrentModel',
        'NotifySuccess',
        'NotifyNoImprovement',
        'AlertOnFailure',
        'RetrainingFailed',
      ];
      for (const state of requiredStates) {
        expect(definition.states[state]).toBeDefined();
      }
    });

    it('should set timeout based on config', () => {
      expect(definition.timeoutSeconds).toBe(DEFAULT_STATE_MACHINE_CONFIG.timeoutHours * 3600);
    });

    it('should have a descriptive comment', () => {
      expect(definition.comment).toContain('retraining');
    });
  });

  describe('State transitions - Happy path (model promoted)', () => {
    it('should follow ExtractData → PrepareDataset → TrainModel → EvaluateModel → CompareWithProduction → DeployNewModel → NotifySuccess', () => {
      expect(definition.states['ExtractData'].next).toBe('PrepareDataset');
      expect(definition.states['PrepareDataset'].next).toBe('TrainModel');
      expect(definition.states['TrainModel'].next).toBe('EvaluateModel');
      expect(definition.states['EvaluateModel'].next).toBe('CompareWithProduction');

      // CompareWithProduction is a Choice state
      const compare = definition.states['CompareWithProduction'];
      expect(compare.type).toBe('Choice');
      expect(compare.choices).toBeDefined();
      expect(compare.choices![0].next).toBe('DeployNewModel');

      expect(definition.states['DeployNewModel'].next).toBe('NotifySuccess');
      expect(definition.states['NotifySuccess'].end).toBe(true);
    });
  });

  describe('State transitions - Happy path (model not promoted)', () => {
    it('should follow CompareWithProduction → KeepCurrentModel → NotifyNoImprovement', () => {
      const compare = definition.states['CompareWithProduction'];
      expect(compare.default).toBe('KeepCurrentModel');
      expect(definition.states['KeepCurrentModel'].next).toBe('NotifyNoImprovement');
      expect(definition.states['NotifyNoImprovement'].end).toBe(true);
    });
  });

  describe('Error handling', () => {
    it('should have retry configuration on TrainModel', () => {
      const trainModel = definition.states['TrainModel'];
      expect(trainModel.retry).toBeDefined();
      expect(trainModel.retry).toHaveLength(1);
      expect(trainModel.retry![0].maxAttempts).toBe(DEFAULT_RETRY_CONFIG.maxRetryAttempts);
      expect(trainModel.retry![0].intervalSeconds).toBe(DEFAULT_RETRY_CONFIG.retryIntervalSeconds);
      expect(trainModel.retry![0].backoffRate).toBe(DEFAULT_RETRY_CONFIG.backoffRate);
    });

    it('should catch training failures and route to AlertOnFailure', () => {
      const trainModel = definition.states['TrainModel'];
      expect(trainModel.catch).toBeDefined();
      expect(trainModel.catch).toHaveLength(1);
      expect(trainModel.catch![0].errorEquals).toContain('States.ALL');
      expect(trainModel.catch![0].next).toBe('AlertOnFailure');
      expect(trainModel.catch![0].resultPath).toBe('$.Error');
    });

    it('should route AlertOnFailure to RetrainingFailed', () => {
      expect(definition.states['AlertOnFailure'].next).toBe('RetrainingFailed');
    });

    it('should have RetrainingFailed as a Fail state with error code', () => {
      const failState = definition.states['RetrainingFailed'];
      expect(failState.type).toBe('Fail');
      expect(failState.error).toBe('RetrainingError');
      expect(failState.cause).toContain('failed after retry');
    });
  });

  describe('State types', () => {
    it('ExtractData should be a Pass state', () => {
      expect(definition.states['ExtractData'].type).toBe('Pass');
    });

    it('PrepareDataset should be a Pass state', () => {
      expect(definition.states['PrepareDataset'].type).toBe('Pass');
    });

    it('TrainModel should be a Task state', () => {
      expect(definition.states['TrainModel'].type).toBe('Task');
    });

    it('EvaluateModel should be a Pass state', () => {
      expect(definition.states['EvaluateModel'].type).toBe('Pass');
    });

    it('CompareWithProduction should be a Choice state', () => {
      expect(definition.states['CompareWithProduction'].type).toBe('Choice');
    });

    it('DeployNewModel should be a Task state', () => {
      expect(definition.states['DeployNewModel'].type).toBe('Task');
    });
  });

  describe('TrainModel configuration', () => {
    it('should use SageMaker createTrainingJob resource', () => {
      const trainModel = definition.states['TrainModel'];
      expect(trainModel.resource).toContain('sagemaker:createTrainingJob');
    });

    it('should configure correct instance type', () => {
      const trainModel = definition.states['TrainModel'];
      const resourceConfig = (trainModel.parameters as any)['ResourceConfig'];
      expect(resourceConfig.InstanceType).toBe(DEFAULT_TRAINING_JOB_CONFIG.instanceType);
    });

    it('should configure correct volume size', () => {
      const trainModel = definition.states['TrainModel'];
      const resourceConfig = (trainModel.parameters as any)['ResourceConfig'];
      expect(resourceConfig.VolumeSizeInGB).toBe(DEFAULT_TRAINING_JOB_CONFIG.volumeSizeInGB);
    });

    it('should configure stopping condition', () => {
      const trainModel = definition.states['TrainModel'];
      const stoppingCondition = (trainModel.parameters as any)['StoppingCondition'];
      expect(stoppingCondition.MaxRuntimeInSeconds).toBe(DEFAULT_TRAINING_JOB_CONFIG.maxRuntimeInSeconds);
    });
  });

  describe('CompareWithProduction - AUC-ROC comparison', () => {
    it('should compare NewModelAuc against CurrentModelAuc', () => {
      const compare = definition.states['CompareWithProduction'];
      expect(compare.choices![0].variable).toBe('$.NewModelAuc');
      expect(compare.choices![0].numericGreaterThanPath).toBe('$.CurrentModelAuc');
    });

    it('should route to DeployNewModel when AUC improves', () => {
      const compare = definition.states['CompareWithProduction'];
      expect(compare.choices![0].next).toBe('DeployNewModel');
    });

    it('should route to KeepCurrentModel when AUC does not improve', () => {
      const compare = definition.states['CompareWithProduction'];
      expect(compare.default).toBe('KeepCurrentModel');
    });
  });

  describe('SNS notifications', () => {
    it('NotifySuccess should use SNS publish resource', () => {
      expect(definition.states['NotifySuccess'].resource).toContain('sns:publish');
    });

    it('NotifyNoImprovement should use SNS publish resource', () => {
      expect(definition.states['NotifyNoImprovement'].resource).toContain('sns:publish');
    });

    it('AlertOnFailure should use SNS publish resource', () => {
      expect(definition.states['AlertOnFailure'].resource).toContain('sns:publish');
    });

    it('AlertOnFailure should have CRITICAL in subject', () => {
      const alert = definition.states['AlertOnFailure'];
      expect((alert.parameters as any)['Subject']).toContain('CRITICAL');
    });
  });

  describe('Custom configuration', () => {
    it('should accept custom training job config', () => {
      const customConfig: RetrainingStateMachineConfig = {
        ...DEFAULT_STATE_MACHINE_CONFIG,
        trainingJob: {
          ...DEFAULT_TRAINING_JOB_CONFIG,
          instanceType: 'ml.p3.2xlarge',
          instanceCount: 2,
          volumeSizeInGB: 100,
          maxRuntimeInSeconds: 7200,
        },
      };

      const customDef = buildRetrainingDefinition(customConfig);
      const trainModel = customDef.states['TrainModel'];
      const resourceConfig = (trainModel.parameters as any)['ResourceConfig'];

      expect(resourceConfig.InstanceType).toBe('ml.p3.2xlarge');
      expect(resourceConfig.InstanceCount).toBe(2);
      expect(resourceConfig.VolumeSizeInGB).toBe(100);
    });

    it('should accept custom retry config', () => {
      const customConfig: RetrainingStateMachineConfig = {
        ...DEFAULT_STATE_MACHINE_CONFIG,
        retry: {
          ...DEFAULT_RETRY_CONFIG,
          maxRetryAttempts: 3,
          retryIntervalSeconds: 120,
          backoffRate: 3.0,
        },
      };

      const customDef = buildRetrainingDefinition(customConfig);
      const trainModel = customDef.states['TrainModel'];

      expect(trainModel.retry![0].maxAttempts).toBe(3);
      expect(trainModel.retry![0].intervalSeconds).toBe(120);
      expect(trainModel.retry![0].backoffRate).toBe(3.0);
    });

    it('should accept custom timeout', () => {
      const customConfig: RetrainingStateMachineConfig = {
        ...DEFAULT_STATE_MACHINE_CONFIG,
        timeoutHours: 12,
      };

      const customDef = buildRetrainingDefinition(customConfig);
      expect(customDef.timeoutSeconds).toBe(12 * 3600);
    });

    it('should use custom bucket name in S3 paths', () => {
      const customDef = buildRetrainingDefinition(
        DEFAULT_STATE_MACHINE_CONFIG,
        'my-custom-bucket',
      );
      const extractData = customDef.states['ExtractData'];
      const trainingDataUri = (extractData.parameters as any)['TrainingDataUri.$'];
      expect(trainingDataUri).toContain('my-custom-bucket');
    });

    it('should use custom SNS topic ARN', () => {
      const customArn = 'arn:aws:sns:eu-west-1:999999999999:my-alerts';
      const customDef = buildRetrainingDefinition(
        DEFAULT_STATE_MACHINE_CONFIG,
        'bucket',
        customArn,
      );
      const notifySuccess = customDef.states['NotifySuccess'];
      expect((notifySuccess.parameters as any)['TopicArn']).toBe(customArn);
    });
  });
});

describe('shouldPromoteModel', () => {
  it('should promote when new model AUC exceeds current', () => {
    const result = shouldPromoteModel(0.87, 0.82);
    expect(result.promote).toBe(true);
  });

  it('should not promote when new model AUC is lower', () => {
    const result = shouldPromoteModel(0.80, 0.85);
    expect(result.promote).toBe(false);
  });

  it('should not promote when new model AUC equals current', () => {
    const result = shouldPromoteModel(0.82, 0.82);
    expect(result.promote).toBe(false);
  });

  it('should not promote when new model AUC is below absolute minimum', () => {
    const result = shouldPromoteModel(0.45, 0.40);
    expect(result.promote).toBe(false);
    expect(result.reason).toContain('absolute minimum');
  });

  it('should respect custom minimum improvement threshold', () => {
    const thresholds = { ...DEFAULT_EVALUATION_THRESHOLDS, minAucImprovement: 0.05 };
    // Improvement is only 0.02, below the 0.05 threshold
    const result = shouldPromoteModel(0.84, 0.82, thresholds);
    expect(result.promote).toBe(false);
    expect(result.reason).toContain('minimum required improvement');
  });

  it('should promote with custom threshold when improvement is sufficient', () => {
    const thresholds = { ...DEFAULT_EVALUATION_THRESHOLDS, minAucImprovement: 0.02 };
    const result = shouldPromoteModel(0.87, 0.82, thresholds);
    expect(result.promote).toBe(true);
  });
});

describe('getHappyPathStates', () => {
  it('should return promoted path when promoted=true', () => {
    const states = getHappyPathStates(true);
    expect(states).toEqual([
      'ExtractData',
      'PrepareDataset',
      'TrainModel',
      'EvaluateModel',
      'CompareWithProduction',
      'DeployNewModel',
      'NotifySuccess',
    ]);
  });

  it('should return kept path when promoted=false', () => {
    const states = getHappyPathStates(false);
    expect(states).toEqual([
      'ExtractData',
      'PrepareDataset',
      'TrainModel',
      'EvaluateModel',
      'CompareWithProduction',
      'KeepCurrentModel',
      'NotifyNoImprovement',
    ]);
  });
});

describe('getErrorPathStates', () => {
  it('should return error path states', () => {
    const states = getErrorPathStates();
    expect(states).toEqual(['TrainModel', 'AlertOnFailure', 'RetrainingFailed']);
  });
});

describe('Utility functions', () => {
  describe('getTrainingJobName', () => {
    it('should format training job name correctly', () => {
      expect(getTrainingJobName('exec-12345')).toBe('propensity-model-exec-12345');
    });
  });

  describe('getEndpointConfigName', () => {
    it('should format endpoint config name correctly', () => {
      expect(getEndpointConfigName('exec-12345')).toBe('propensity-endpoint-config-exec-12345');
    });
  });

  describe('getS3Paths', () => {
    it('should generate correct S3 URIs', () => {
      const paths = getS3Paths('my-bucket', 'exec-001');
      expect(paths.trainingDataUri).toBe('s3://my-bucket/processed/training-datasets/exec-001');
      expect(paths.modelOutputUri).toBe('s3://my-bucket/models/training-output/exec-001');
      expect(paths.evaluationReportUri).toBe('s3://my-bucket/models/evaluation-reports/exec-001');
    });

    it('should use custom config prefixes', () => {
      const customConfig = {
        ...DEFAULT_STATE_MACHINE_CONFIG,
        trainingDataPrefix: 'custom/data',
        modelOutputPrefix: 'custom/models',
        evaluationReportPrefix: 'custom/reports',
      };
      const paths = getS3Paths('bucket', 'exec-002', customConfig);
      expect(paths.trainingDataUri).toBe('s3://bucket/custom/data/exec-002');
      expect(paths.modelOutputUri).toBe('s3://bucket/custom/models/exec-002');
      expect(paths.evaluationReportUri).toBe('s3://bucket/custom/reports/exec-002');
    });
  });
});

describe('validateDefinition', () => {
  it('should validate the default definition as valid', () => {
    const def = buildRetrainingDefinition();
    const result = validateDefinition(def);
    expect(result.isValid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('should detect invalid startAt reference', () => {
    const def: StateMachineDefinition = {
      comment: 'test',
      startAt: 'NonExistentState',
      states: { SomeState: { type: 'Pass', end: true } },
      timeoutSeconds: 3600,
    };
    const result = validateDefinition(def);
    expect(result.isValid).toBe(false);
    expect(result.errors[0]).toContain('NonExistentState');
  });

  it('should detect invalid next reference', () => {
    const def: StateMachineDefinition = {
      comment: 'test',
      startAt: 'Start',
      states: {
        Start: { type: 'Pass', next: 'DoesNotExist' },
      },
      timeoutSeconds: 3600,
    };
    const result = validateDefinition(def);
    expect(result.isValid).toBe(false);
    expect(result.errors[0]).toContain('DoesNotExist');
  });

  it('should detect missing timeout', () => {
    const def: StateMachineDefinition = {
      comment: 'test',
      startAt: 'Start',
      states: { Start: { type: 'Pass', end: true } },
      timeoutSeconds: 0,
    };
    const result = validateDefinition(def);
    expect(result.isValid).toBe(false);
    expect(result.errors[0]).toContain('timeout');
  });

  it('should warn about unreachable states', () => {
    const def: StateMachineDefinition = {
      comment: 'test',
      startAt: 'Start',
      states: {
        Start: { type: 'Pass', end: true },
        Orphan: { type: 'Pass', end: true },
      },
      timeoutSeconds: 3600,
    };
    const result = validateDefinition(def);
    expect(result.isValid).toBe(true); // warnings don't affect validity
    expect(result.warnings.some(w => w.includes('Orphan'))).toBe(true);
  });
});

describe('Configuration constants', () => {
  it('DEFAULT_TRAINING_JOB_CONFIG should have sensible defaults', () => {
    expect(DEFAULT_TRAINING_JOB_CONFIG.instanceType).toBe('ml.m5.xlarge');
    expect(DEFAULT_TRAINING_JOB_CONFIG.instanceCount).toBe(1);
    expect(DEFAULT_TRAINING_JOB_CONFIG.volumeSizeInGB).toBeGreaterThan(0);
    expect(DEFAULT_TRAINING_JOB_CONFIG.maxRuntimeInSeconds).toBeGreaterThan(0);
  });

  it('DEFAULT_EVALUATION_THRESHOLDS should have valid ranges', () => {
    expect(DEFAULT_EVALUATION_THRESHOLDS.absoluteMinAuc).toBeGreaterThanOrEqual(0);
    expect(DEFAULT_EVALUATION_THRESHOLDS.absoluteMinAuc).toBeLessThanOrEqual(1);
    expect(DEFAULT_EVALUATION_THRESHOLDS.minAucImprovement).toBeGreaterThanOrEqual(0);
  });

  it('DEFAULT_RETRY_CONFIG should retry at least once', () => {
    expect(DEFAULT_RETRY_CONFIG.maxRetryAttempts).toBeGreaterThanOrEqual(1);
    expect(DEFAULT_RETRY_CONFIG.retryIntervalSeconds).toBeGreaterThan(0);
    expect(DEFAULT_RETRY_CONFIG.backoffRate).toBeGreaterThanOrEqual(1);
  });

  it('DEFAULT_STATE_MACHINE_CONFIG should use 90 days lookback', () => {
    expect(DEFAULT_STATE_MACHINE_CONFIG.defaultLookbackDays).toBe(90);
  });

  it('DEFAULT_STATE_MACHINE_CONFIG should have 6 hour timeout', () => {
    expect(DEFAULT_STATE_MACHINE_CONFIG.timeoutHours).toBe(6);
  });
});
