import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as test from 'node:test';

import { verifyWorkerProgress } from '../../../../scripts/verify-worker-progress.mjs';

test.test('O19/O24: one default foreground worker settles 16 exited-sender commitments under 10k retained histories and three concurrent clients', { timeout: 240000 }, async (testContext) => {
  const report = await verifyWorkerProgress();

  if (process.env.AGENT_INBOX_PROGRESS_REPORT) fs.writeFileSync(process.env.AGENT_INBOX_PROGRESS_REPORT, `${JSON.stringify(report, null, 2)}\n`);

  testContext.diagnostic(JSON.stringify(report));
  assert.deepEqual(report.failures, []);
});
