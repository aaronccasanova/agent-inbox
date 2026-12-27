import * as fs from 'node:fs';

import { execute, openStore, startEngine } from '../packages/core/src/index.mjs';
import { createStore } from '../packages/core/src/storage.mjs';

const request = JSON.parse(process.env.AGENT_MAIL_TEST_REQUEST);
const options = {};
if (request.operation === 'sendMessage' && request.input.senderMailboxId === undefined && !request.context.defaultMailboxId) request.input.senderMailboxId = request.input.recipientAddresses?.[0]?.mailboxId;
if (request.now !== undefined) options.clock = () => request.now;
if (request.random !== undefined) options.random = () => request.random;
if (request.crashPoint) options.fault = (point) => { if (point === request.crashPoint) process.kill(process.pid, 'SIGKILL'); };
if (request.deliver === 'submit') options.deliver = async () => ({ outcome: 'submitted', code: null, diagnostic: null, diagnosticTruncated: false });
if (request.deliver === 'slow') options.deliver = async () => { fs.writeFileSync(request.marker, 'started'); await new Promise((resolve) => setTimeout(resolve, 1000)); return { outcome: 'submitted', code: null, diagnostic: null, diagnosticTruncated: false }; };
if (request.pauseBeforeAcceptance) options.recipientAvailability = () => { fs.writeFileSync(request.marker, 'paused'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500); };
if (request.operation === 'startEngine' && request.crashPoint === 'afterAcquisitionCommit') {
  const store = openStore(request.context);
  const handle = await startEngine({
    ...store,
    transact(callback, budget) {
      const ownership = store.transact(callback, budget);

      process.kill(process.pid, 'SIGKILL');
      return ownership;
    },
  }, request.input, options);

  fs.writeSync(1, `${JSON.stringify(handle.started)}\n`);
  await handle.stop();
} else if (request.createDirect) {
  const result = createStore(request.input, options);
  fs.writeSync(1, `${JSON.stringify(result)}\n`);
} else {
  const result = await execute(request.operation, request.input, request.context, options);
  if (request.closeStdout) fs.closeSync(1);
  fs.writeSync(1, `${JSON.stringify(result)}\n`);
}
