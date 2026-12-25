/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { WorkflowExecutionDto } from '@kbn/workflows';
import { readStepOutput } from './j2a';

/**
 * Records served for one scripted J2b run of `system-security-forensics-run-endpoint-analysis`,
 * in the served order. Ids are shortened and each output value is stripped, its keys kept.
 */
const served = {
  stepExecutions: [
    { id: '912c875153a8', stepId: 'forensic_analysis', stepType: 'step_level_timeout' },
    {
      id: '7065317830f3',
      stepId: 'forensic_analysis',
      stepType: 'ai.agent',
      output: { message: '-', structured_output: '-', metadata: '-' },
    },
    { id: '1487e5271a20', stepId: 'acknowledge_attack_alerts', stepType: 'retry' },
    { id: '005ad140fb96', stepId: 'acknowledge_attack_alerts', stepType: 'step_level_timeout' },
    {
      id: 'b2c8b762e786',
      stepId: 'acknowledge_attack_alerts',
      stepType: 'kibana.SetAlertsStatus',
      output: { total: '-', updated: '-' },
    },
  ].map((step) => ({ ...step, status: 'completed' })),
} as unknown as WorkflowExecutionDto;

describe('readStepOutput', () => {
  it('reads past the timeout-zone record, which has no output', () => {
    expect(readStepOutput(served, 'forensic_analysis')).toHaveProperty('structured_output');
    expect(readStepOutput(served, 'acknowledge_attack_alerts')).toHaveProperty('updated');
  });

  it('takes the last record that has an output', () => {
    const execution = {
      stepExecutions: [
        { stepId: 'a', output: { n: 1 } },
        { stepId: 'a', output: { n: 2 } },
        { stepId: 'a' },
      ],
    } as unknown as WorkflowExecutionDto;
    expect(readStepOutput(execution, 'a')).toStrictEqual({ n: 2 });
  });

  it('is undefined when no record of the step has an output', () => {
    expect(readStepOutput(served, 'resolve_verdict')).toBeUndefined();
  });
});
