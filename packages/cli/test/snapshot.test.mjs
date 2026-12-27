import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as test from "node:test";
import * as url from "node:url";

const repositoryDirPath = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "../../..");

await test.test("Local snapshot includes sibling packages and runs after moving away from the original snapshot", () => {
  const tempDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-mail-snapshot-"));

  try {
    const packageResult = childProcess.spawnSync(process.execPath, [path.join(repositoryDirPath, "scripts/package-snapshot.mjs"), "--output", tempDirPath], { cwd: repositoryDirPath, encoding: "utf8", timeout: 15000 });

    assert.equal(packageResult.status, 0, packageResult.stderr);

    const snapshotDirPath = packageResult.stdout.trim();
    const destinationDirPath = path.join(tempDirPath, "installation with spaces");
    const installResult = childProcess.spawnSync(process.execPath, [path.join(repositoryDirPath, "scripts/install-snapshot.mjs"), "--snapshot", snapshotDirPath, "--destination", destinationDirPath], { encoding: "utf8", timeout: 15000 });

    assert.equal(installResult.status, 0, installResult.stderr);
    assert.equal(fs.readlinkSync(path.join(destinationDirPath, "packages/cli/node_modules/@agent-mail/core")), "../../../core");
    assert.ok(fs.realpathSync(path.join(destinationDirPath, "packages/cli/node_modules/@agent-mail/core")).startsWith(fs.realpathSync(destinationDirPath)));

    fs.rmSync(snapshotDirPath, { recursive: true });

    const executableFilePath = path.join(destinationDirPath, "bin/agent-mail");
    const manifestFilePath = path.join(tempDirPath, "instance.json");
    const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("AGENT_MAIL_")));

    function runInstalled(arguments_, input) {
      const result = childProcess.spawnSync(executableFilePath, arguments_, {
        cwd: tempDirPath,
        env: { ...environment, AGENT_MAIL_INSTANCE: manifestFilePath },
        encoding: "utf8",
        timeout: 10000,
        input: JSON.stringify(input),
      });

      assert.equal(result.status, 0, result.stdout + result.stderr);
      return JSON.parse(result.stdout).data;
    }

    assert.equal(installResult.stdout.trim(), executableFilePath);
    assert.equal(runInstalled(["version"]).apiVersion, 2);

    const instance = runInstalled(["instance", "create", "--input", "-"], {
      instanceId: "snapshot-instance",
      manifestFilePath,
      storage: { driver: "sqlite", options: { databaseFilePath: path.join(tempDirPath, "data.sqlite") } },
    });

    assert.equal(instance.instanceId, "snapshot-instance");

    for (const mailboxId of ["researcher", "reviewer"]) runInstalled(["mailbox", "create", "--mailbox-id", mailboxId]);

    const noticeFilePath = path.join(tempDirPath, "notice.json");

    runInstalled(["notification", "route", "configure", "--input", "-"], {
      requestId: "configure",
      mailboxId: "reviewer",
      action: {
        kind: "command",
        executableFilePath: process.execPath,
        arguments: ["-e", 'require("node:fs").writeFileSync(process.argv[1], require("node:fs").readFileSync(0))', noticeFilePath],
        workingDirPath: tempDirPath,
      },
    });
    runInstalled(["notification", "route", "enable", "--mailbox", "reviewer", "--request-id", "enable"]);
    runInstalled(["send", "--from", "researcher", "--to", "reviewer", "--message-id", "review-01", "--text", "Ready for review."]);
    assert.equal(runInstalled(["send", "status", "--message-id", "review-01"]).sendResult.overall, "accepted");
    assert.equal(runInstalled(["engine", "step"]).attemptsSettled, 1);
    runInstalled(["send", "--from", "researcher", "--to", "reviewer", "--message-id", "review-02", "--text", "Later arrival."]);

    const notice = JSON.parse(fs.readFileSync(noticeFilePath, "utf8"));

    assert.equal(notice.version, 1);
    assert.equal(notice.mailboxId, "reviewer");
    assert.equal(notice.inspectionCommand.executable, fs.realpathSync(executableFilePath));
    assert.deepEqual(notice.inspectionCommand.arguments, [
      "inbox", "list", "--instance", manifestFilePath, "--mailbox", "reviewer",
      "--notice-id", notice.noticeId, "--read-state", "unread", "--placement", "inbox",
    ]);

    const inspection = childProcess.spawnSync(notice.inspectionCommand.executable, notice.inspectionCommand.arguments, { cwd: tempDirPath, env: environment, encoding: "utf8", timeout: 5000 });

    assert.equal(inspection.status, 0, inspection.stdout + inspection.stderr);
    assert.deepEqual(JSON.parse(inspection.stdout).data.items.map((message) => message.messageId), ["review-01"]);
    assert.equal(runInstalled(["inbox", "list", "--mailbox", "reviewer", "--read-state", "unread"]).items.length, 2);

    const existingResult = childProcess.spawnSync(process.execPath, [path.join(repositoryDirPath, "scripts/install-snapshot.mjs"), "--destination", destinationDirPath], { encoding: "utf8", timeout: 5000 });

    assert.equal(existingResult.status, 1);
    assert.match(existingResult.stderr, /already exists/);
    assert.equal(runInstalled(["version"]).apiVersion, 2);
  } finally {
    fs.rmSync(tempDirPath, { recursive: true, force: true });
  }
});

await test.test("The installer rejects a foreign product before creating its destination", (testContext) => {
  const snapshotDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "foreign-snapshot-"));
  const destinationDirPath = path.join(snapshotDirPath, "destination");
  testContext.after(() => fs.rmSync(snapshotDirPath, { recursive: true, force: true }));
  fs.writeFileSync(path.join(snapshotDirPath, "snapshot.json"), JSON.stringify({
    version: 1, product: "other", distribution: "local-source-snapshot",
  }));

  const result = childProcess.spawnSync(process.execPath, [
    path.join(repositoryDirPath, "scripts/install-snapshot.mjs"), "--snapshot", snapshotDirPath, "--destination", destinationDirPath,
  ], { encoding: "utf8", timeout: 5000 });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unsupported snapshot format/);
  assert.equal(fs.existsSync(destinationDirPath), false);
});

await test.test("Snapshot install requires an explicit absolute destination", () => {
  for (const arguments_ of [[], ["--destination", "relative"], ["--destination", "/tmp/unused", "--unknown", "value"]]) {
    const installResult = childProcess.spawnSync(process.execPath, [path.join(repositoryDirPath, "scripts/install-snapshot.mjs"), ...arguments_], { encoding: "utf8", timeout: 5000 });

    assert.equal(installResult.status, 1);
  }
});
