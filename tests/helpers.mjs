import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as url from 'node:url';

import { execute } from '../packages/core/src/index.mjs';

export const repositoryDirPath = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..');
export const cliFilePath = path.join(repositoryDirPath, 'packages/cli/dist/index.mjs');

export async function createFixture(testContext, settings = {}) {
  const directoryPath = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mail-test-'));
  testContext.after(() => fs.rmSync(directoryPath, { recursive: true, force: true }));
  const context = { instanceManifestFilePath: path.join(directoryPath, 'instance.json') };
  const input = { instanceId: 'test-instance', manifestFilePath: context.instanceManifestFilePath, storage: { driver: 'sqlite', options: { databaseFilePath: path.join(directoryPath, 'state.sqlite') } }, settings };
  const result = await execute('createInstance', input);
  if (!result.ok) throw new Error(JSON.stringify(result));
  return { directoryPath, context, input, databaseFilePath: input.storage.options.databaseFilePath, async call(operation, input, options) {
    const result = await execute(operation, input, context, options);
    if (operation === 'createMailbox' && result.ok && !context.defaultMailboxId) context.defaultMailboxId = input.mailboxId;
    return result;
  } };
}

export async function runProcessWorker(request) {
  const childProcess = await import('node:child_process');
  return await new Promise((resolve, reject) => {
    const child = childProcess.spawn(process.execPath, ['--no-warnings', path.join(repositoryDirPath, 'tests/process-worker.mjs')], { env: { ...process.env, AGENT_MAIL_TEST_REQUEST: JSON.stringify(request) }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      try { resolve({ code, signal, result: stdout.trim() ? JSON.parse(stdout) : null, stderr }); }
      catch { reject(new Error(stderr || stdout)); }
    });
  });
}
