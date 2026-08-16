#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { PersonalizedCampaignsStack } from '../lib/personalized-campaigns-stack';

const app = new cdk.App();

new PersonalizedCampaignsStack(app, 'PersonalizedCampaignsStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? 'eu-west-1',
  },
  description: 'Motor de Campañas Personalizadas - Real-time decision engine for personalized banking offers',
});

app.synth();
