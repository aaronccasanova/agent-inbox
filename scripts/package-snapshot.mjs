import * as childProcess from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as url from "node:url";

import { buildPackages } from "./build.mjs";

const repositoryDirPath = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");

if (process.argv[1] && path.resolve(process.argv[1]) === url.fileURLToPath(import.meta.url)) {
  try {
    const snapshotDirPath = await packageSnapshot(parseOptions(process.argv.slice(2)));

    process.stdout.write(`${snapshotDirPath}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}

export async function packageSnapshot(options = {}) {
  const rootPackage = JSON.parse(await fs.readFile(path.join(repositoryDirPath, "package.json"), "utf8"));
  const snapshotName = `agent-mail-${rootPackage.version}-${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomBytes(3).toString("hex")}`;
  const outputDirPath = options.outputDirPath ?? path.join(repositoryDirPath, "artifacts");

  if (!path.isAbsolute(outputDirPath)) throw new Error("Snapshot output directory must be absolute.");

  await fs.mkdir(outputDirPath, { recursive: true });

  const snapshotDirPath = path.join(outputDirPath, snapshotName);

  await fs.mkdir(snapshotDirPath);
  await buildPackages({ outputDirPath: path.join(snapshotDirPath, "packages"), quiet: true });

  for (const packageName of ["core", "cli"]) {
    const packageDirPath = path.join(snapshotDirPath, "packages", packageName);
    const packageManifest = JSON.parse(await fs.readFile(path.join(repositoryDirPath, "packages", packageName, "package.json"), "utf8"));

    delete packageManifest.dependencies;
    await fs.mkdir(packageDirPath, { recursive: true });
    await fs.writeFile(path.join(packageDirPath, "package.json"), `${JSON.stringify(packageManifest, null, 2)}\n`);
  }

  await fs.mkdir(path.join(snapshotDirPath, "packages/cli/node_modules/@agent-mail"), { recursive: true });
  await fs.symlink("../../../core", path.join(snapshotDirPath, "packages/cli/node_modules/@agent-mail/core"), "dir");
  await fs.mkdir(path.join(snapshotDirPath, "bin"));
  await fs.symlink("../packages/cli/dist/index.mjs", path.join(snapshotDirPath, "bin/agent-mail"));
  await fs.chmod(path.join(snapshotDirPath, "packages/cli/dist/index.mjs"), 0o755);
  await fs.copyFile(path.join(repositoryDirPath, "README.md"), path.join(snapshotDirPath, "README.md"));
  await fs.cp(path.join(repositoryDirPath, "docs"), path.join(snapshotDirPath, "docs"), { recursive: true });

  const revisionResult = childProcess.spawnSync("git", ["rev-parse", "HEAD"], { cwd: repositoryDirPath, encoding: "utf8" });
  const statusResult = childProcess.spawnSync("git", ["status", "--porcelain"], { cwd: repositoryDirPath, encoding: "utf8" });

  await fs.writeFile(path.join(snapshotDirPath, "snapshot.json"), `${JSON.stringify({ version: 1, product: "agent-mail", productVersion: rootPackage.version, createdAt: new Date().toISOString(), sourceRevision: revisionResult.status === 0 ? revisionResult.stdout.trim() : null, sourceDirty: statusResult.status === 0 ? Boolean(statusResult.stdout.trim()) : null, nodeMinimum: rootPackage.engines.node.replace(/^>=/, ""), distribution: "local-source-snapshot" }, null, 2)}\n`);

  return snapshotDirPath;
}

export function parseOptions(arguments_) {
  if (arguments_.length === 0) return {};
  if (arguments_.length !== 2 || arguments_[0] !== "--output") throw new Error("Usage: pnpm package:snapshot [--output <absolute directory>]");

  return { outputDirPath: arguments_[1] };
}
