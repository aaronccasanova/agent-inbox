import * as assert from 'node:assert/strict';
import * as childProcess from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as url from 'node:url';

import { execute } from '../packages/core/src/index.mjs';

await verifySchemaBoundary();

async function verifySchemaBoundary() {
  if (!process.argv[2]) throw new Error('Supply a checkout of the schema-1 source revision.');

  const oldSourceDirPath = path.resolve(process.argv[2]);
  const temporaryDirPath = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-inbox-schema-boundary-'));
  const manifestFilePath = path.join(temporaryDirPath, 'instance.json');
  const databaseFilePath = path.join(temporaryDirPath, 'state.sqlite');
  const context = { instanceManifestFilePath: manifestFilePath, defaultInboxId: 'sender' };

  try {
    assert.equal((await execute('createInstance', { instanceId: 'boundary', manifestFilePath, storage: { driver: 'sqlite', options: { databaseFilePath } } })).ok, true);
    assert.equal((await execute('createInbox', { inboxId: 'sender' }, context)).ok, true);
    assert.equal((await execute('sendMessage', { messageId: 'retained', recipientInboxIds: ['sender'], body: 'retained original content' }, context)).data.overall, 'accepted');
    const before = crypto.createHash('sha256').update(fs.readFileSync(databaseFilePath)).digest('hex');
    const oldSourceUrl = url.pathToFileURL(path.join(oldSourceDirPath, 'packages/core/src/index.mjs')).href;
    const child = childProcess.spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '--eval', `
      const { execute } = await import(process.argv[1]);
      const context = JSON.parse(process.argv[2]);
      const version = await execute('getVersion', {});
      const inbox = await execute('createInbox', { inboxId: 'old-writer' }, context);
      const send = await execute('sendMessage', { messageId: 'old-send', recipientInboxIds: ['sender'], senderInboxId: 'sender', body: 'must not commit' }, context);
      process.stdout.write(JSON.stringify({ version, inbox, send }));
    `, oldSourceUrl, JSON.stringify(context)], { encoding: 'utf8', timeout: 10000 });
    assert.equal(child.status, 0, child.stderr);
    const oldResults = JSON.parse(child.stdout);
    assert.equal(oldResults.version.data.apiVersion, 1);
    for (const result of [oldResults.inbox, oldResults.send]) {
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'SCHEMA_UNSUPPORTED');
      assert.equal(result.error.outcome, 'noEffect');
    }
    const after = crypto.createHash('sha256').update(fs.readFileSync(databaseFilePath)).digest('hex');
    assert.equal(after, before);
    assert.equal((await execute('getMessage', { inboxId: 'sender', messageId: 'retained' }, context)).data.body, 'retained original content');
    assert.equal((await execute('getSendStatus', { messageId: 'old-send' }, context)).data.found, false);
    assert.equal((await execute('getInbox', { inboxId: 'old-writer' }, context)).error.code, 'INBOX_NOT_FOUND');
    const report = {
      verifiedAt: new Date().toISOString(),
      sourceRevision: childProcess.execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      oldSourceRevision: childProcess.execFileSync('git', ['rev-parse', 'HEAD'], { cwd: oldSourceDirPath, encoding: 'utf8' }).trim(),
      oldApiVersion: oldResults.version.data.apiVersion,
      targetSchemaVersion: (await execute('getInstance', {}, context)).data.schemaVersion,
      oldCreateInboxError: oldResults.inbox.error.code,
      oldSendError: oldResults.send.error.code,
      databaseBytesUnchanged: true,
      retainedContentPreserved: true,
      newEffectsAbsent: true,
    };
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } finally {
    fs.rmSync(temporaryDirPath, { recursive: true, force: true });
  }
}
