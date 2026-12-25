/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { j1Quality } from './j1_quality';

const closedFp = { status: 'closed', reason: 'false_positive', tags: [] };
const open = { status: 'open', tags: [] };

describe('j1Quality', () => {
  it('counts the closed false positives and the true positives left open', () => {
    expect(j1Quality([closedFp, closedFp, open, open])).toMatchObject({
      fp_alerts_closed: 2,
      fp_alerts_total: 2,
      tp_alerts_open: 2,
      tp_alerts_total: 2,
    });
  });

  it('does not count a false positive left open, or closed for another reason', () => {
    const closedOtherwise = { status: 'closed', reason: 'duplicate', tags: [] };
    expect(j1Quality([open, closedOtherwise, closedFp, open])).toMatchObject({
      fp_alerts_closed: 0,
      tp_alerts_open: 1,
    });
  });
});
