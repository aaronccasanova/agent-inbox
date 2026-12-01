import * as childProcess from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as url from "node:url";

const repositoryDirPath = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");

if (process.argv[1] && path.resolve(process.argv[1]) === url.fileURLToPath(import.meta.url)) await buildPackages();

export async function buildPackages(options = {}) {
  for (const packageName of ["core", "cli"]) {
    const sourceDirPath = path.join(repositoryDirPath, "packages", packageName, "src");
    const outputDirPath = path.join(options.outputDirPath ?? path.join(repositoryDirPath, "packages"), packageName, "dist");
    const sourceFileNames = await fs.readdir(sourceDirPath, { recursive: true });

    for (const sourceFileName of sourceFileNames) {
      if (!sourceFileName.endsWith(".mjs")) continue;

      const syntaxCheck = childProcess.spawnSync(process.execPath, ["--check", path.join(sourceDirPath, sourceFileName)], { encoding: "utf8" });

      if (syntaxCheck.status !== 0) throw new Error(syntaxCheck.stderr || "JavaScript syntax check failed.");
    }

    await fs.rm(outputDirPath, { recursive: true, force: true });
    await fs.cp(sourceDirPath, outputDirPath, { recursive: true });
  }

  await fs.chmod(path.join(options.outputDirPath ?? path.join(repositoryDirPath, "packages"), "cli/dist/index.mjs"), 0o755);
  if (!options.quiet) process.stdout.write("Built core and CLI from local source.\n");
}
