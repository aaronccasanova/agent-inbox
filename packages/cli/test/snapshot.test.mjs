import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as test from "node:test";
import * as url from "node:url";

const repositoryDirPath = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "../../..");

await test.test("Local snapshot includes sibling packages and runs after moving away from the original snapshot", () => {
  const tempDirPath = fs.mkdtempSync(path.join(os.tmpdir(), "agent-inbox-snapshot-"));

  try {
    const packageResult = childProcess.spawnSync(process.execPath, [path.join(repositoryDirPath, "scripts/package-snapshot.mjs"), "--output", tempDirPath], { cwd: repositoryDirPath, encoding: "utf8", timeout: 15000 });

    assert.equal(packageResult.status, 0, packageResult.stderr);

    const snapshotDirPath = packageResult.stdout.trim();
    const destinationDirPath = path.join(tempDirPath, "installation with spaces");
    const installResult = childProcess.spawnSync(process.execPath, [path.join(repositoryDirPath, "scripts/install-snapshot.mjs"), "--snapshot", snapshotDirPath, "--destination", destinationDirPath], { encoding: "utf8", timeout: 15000 });

    assert.equal(installResult.status, 0, installResult.stderr);
    assert.equal(fs.readlinkSync(path.join(destinationDirPath, "packages/cli/node_modules/@agent-inbox/core")), "../../../core");
    assert.ok(fs.realpathSync(path.join(destinationDirPath, "packages/cli/node_modules/@agent-inbox/core")).startsWith(fs.realpathSync(destinationDirPath)));

    fs.rmSync(snapshotDirPath, { recursive: true });

    const executableFilePath = path.join(destinationDirPath, "bin/agent-inbox");
    const versionResult = childProcess.spawnSync(executableFilePath, ["version"], { cwd: tempDirPath, encoding: "utf8", timeout: 5000 });

    assert.equal(versionResult.status, 0, versionResult.stderr);
    assert.equal(JSON.parse(versionResult.stdout).data.apiVersion, 1);

    const createResult = childProcess.spawnSync(executableFilePath, ["instance", "create", "--input", "-"], { cwd: tempDirPath, encoding: "utf8", timeout: 5000, input: JSON.stringify({ instanceId: "snapshot-instance", manifestFilePath: path.join(tempDirPath, "instance.json"), storage: { driver: "sqlite", options: { databaseFilePath: path.join(tempDirPath, "data.sqlite") } } }) });

    assert.equal(createResult.status, 0, createResult.stdout + createResult.stderr);
    assert.equal(JSON.parse(createResult.stdout).data.instanceId, "snapshot-instance");

    const existingResult = childProcess.spawnSync(process.execPath, [path.join(repositoryDirPath, "scripts/install-snapshot.mjs"), "--destination", destinationDirPath], { encoding: "utf8", timeout: 5000 });

    assert.equal(existingResult.status, 1);
    assert.match(existingResult.stderr, /already exists/);
    assert.equal(childProcess.spawnSync(executableFilePath, ["version"], { encoding: "utf8" }).status, 0);
  } finally {
    fs.rmSync(tempDirPath, { recursive: true, force: true });
  }
});

await test.test("Snapshot install requires an explicit absolute destination", () => {
  for (const arguments_ of [[], ["--destination", "relative"], ["--destination", "/tmp/unused", "--unknown", "value"]]) {
    const installResult = childProcess.spawnSync(process.execPath, [path.join(repositoryDirPath, "scripts/install-snapshot.mjs"), ...arguments_], { encoding: "utf8", timeout: 5000 });

    assert.equal(installResult.status, 1);
  }
});
