import * as cdk from 'aws-cdk-lib';
import * as sagemaker from 'aws-cdk-lib/aws-sagemaker';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as applicationautoscaling from 'aws-cdk-lib/aws-applicationautoscaling';
import { Construct } from 'constructs';

/**
 * Props for the ScoringPlatform construct.
 */
export interface ScoringPlatformProps {
  /** SageMaker endpoint instance type (e.g., 'ml.m5.xlarge'). */
  instanceType: string;
  /** Minimum number of instances for the endpoint. */
  minInstanceCount: number;
  /** Maximum number of instances for auto-scaling. */
  maxInstanceCount: number;
  /** Target invocations per instance for auto-scaling. */
  targetInvocationsPerInstance: number;
  /** S3 URI for the model artifact. */
  modelDataUrl?: string;
  /** Enable shadow variant for A/B testing. */
  enableShadowVariant: boolean;
}

/**
 * ScoringPlatform construct.
 *
 * Provisions the ML scoring infrastructure:
 * - SageMaker Endpoint with production variant (auto-scaling)
 * - Optional shadow variant for A/B testing of new models
 * - SageMaker Model Registry for model versioning
 * - Auto-scaling policy with target tracking on InvocationsPerInstance
 */
export class ScoringPlatform extends Construct {
  /** The SageMaker endpoint resource. */
  public readonly endpoint: sagemaker.CfnEndpoint;
  /** The SageMaker model resource. */
  public readonly model: sagemaker.CfnModel;
  /** The SageMaker endpoint configuration. */
  public readonly endpointConfig: sagemaker.CfnEndpointConfig;
  /** The Model Package Group for the Model Registry. */
  public readonly modelPackageGroup: sagemaker.CfnModelPackageGroup;

  constructor(scope: Construct, id: string, props: ScoringPlatformProps) {
    super(scope, id);

    // IAM execution role for SageMaker
    const executionRole = new iam.Role(this, 'SageMakerExecutionRole', {
      assumedBy: new iam.ServicePrincipal('sagemaker.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSageMakerFullAccess'),
      ],
      description: 'Execution role for SageMaker scoring endpoint',
    });

    // SageMaker Model
    this.model = new sagemaker.CfnModel(this, 'ScoringModel', {
      executionRoleArn: executionRole.roleArn,
      primaryContainer: {
        image: cdk.Fn.sub(
          '${AWS::AccountId}.dkr.ecr.${AWS::Region}.amazonaws.com/scoring-model:latest'
        ),
        modelDataUrl: props.modelDataUrl ?? 's3://placeholder-bucket/model/model.tar.gz',
      },
      modelName: cdk.Fn.sub('scoring-model-${AWS::StackName}'),
    });

    // Build production variants
    const productionVariants: sagemaker.CfnEndpointConfig.ProductionVariantProperty[] = [
      {
        variantName: 'production',
        modelName: this.model.attrModelName,
        instanceType: props.instanceType,
        initialInstanceCount: props.minInstanceCount,
        initialVariantWeight: 1.0,
      },
    ];

    // Optionally add shadow variant for A/B testing
    const shadowProductionVariants: sagemaker.CfnEndpointConfig.ProductionVariantProperty[] | undefined =
      props.enableShadowVariant
        ? [
            {
              variantName: 'shadow',
              modelName: this.model.attrModelName,
              instanceType: props.instanceType,
              initialInstanceCount: 1,
              initialVariantWeight: 1.0,
            },
          ]
        : undefined;

    // SageMaker Endpoint Configuration
    this.endpointConfig = new sagemaker.CfnEndpointConfig(this, 'ScoringEndpointConfig', {
      productionVariants,
      shadowProductionVariants,
      endpointConfigName: cdk.Fn.sub('scoring-endpoint-config-${AWS::StackName}'),
    });
    this.endpointConfig.addDependency(this.model);

    // SageMaker Endpoint
    this.endpoint = new sagemaker.CfnEndpoint(this, 'ScoringEndpoint', {
      endpointConfigName: this.endpointConfig.attrEndpointConfigName,
      endpointName: cdk.Fn.sub('scoring-endpoint-${AWS::StackName}'),
    });
    this.endpoint.addDependency(this.endpointConfig);

    // Auto-scaling policy using Application Auto Scaling
    // Register the SageMaker endpoint variant as a scalable target
    const scalableTarget = new applicationautoscaling.ScalableTarget(this, 'ScalableTarget', {
      serviceNamespace: applicationautoscaling.ServiceNamespace.SAGEMAKER,
      resourceId: `endpoint/${this.endpoint.attrEndpointName}/variant/production`,
      scalableDimension: 'sagemaker:variant:DesiredInstanceCount',
      minCapacity: props.minInstanceCount,
      maxCapacity: props.maxInstanceCount,
    });
    scalableTarget.node.addDependency(this.endpoint);

    // Target tracking scaling policy on InvocationsPerInstance
    scalableTarget.scaleToTrackMetric('InvocationsTracking', {
      targetValue: props.targetInvocationsPerInstance,
      predefinedMetric: applicationautoscaling.PredefinedMetric.SAGEMAKER_VARIANT_INVOCATIONS_PER_INSTANCE,
      scaleInCooldown: cdk.Duration.seconds(300),
      scaleOutCooldown: cdk.Duration.seconds(60),
    });

    // SageMaker Model Package Group (Model Registry)
    this.modelPackageGroup = new sagemaker.CfnModelPackageGroup(this, 'ModelRegistry', {
      modelPackageGroupName: cdk.Fn.sub('scoring-model-registry-${AWS::StackName}'),
      modelPackageGroupDescription:
        'Model registry for propensity scoring models. Tracks model versions for production and A/B testing.',
    });
  }
}
