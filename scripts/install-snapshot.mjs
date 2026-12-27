import * as fs from "node:fs/promises";
import * as path from "node:path";

import { packageSnapshot } from "./package-snapshot.mjs";

await installSnapshot();

async function installSnapshot() {
  try {
    const options = parseOptions(process.argv.slice(2));

    if (!options.destinationDirPath || !path.isAbsolute(options.destinationDirPath)) throw new Error("An explicit absolute --destination directory is required.");
    if (options.snapshotDirPath && !path.isAbsolute(options.snapshotDirPath)) throw new Error("--snapshot must be an absolute snapshot directory.");

    try {
      await fs.lstat(options.destinationDirPath);
      throw new Error("Destination already exists. Select a new directory to preserve the current installation.");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }

    const snapshotDirPath = options.snapshotDirPath ?? await packageSnapshot();
    const snapshot = JSON.parse(await fs.readFile(path.join(snapshotDirPath, "snapshot.json"), "utf8"));

    if (snapshot.product !== "agent-mail" || snapshot.version !== 1 || snapshot.distribution !== "local-source-snapshot") throw new Error("Unsupported snapshot format.");

    await fs.mkdir(path.dirname(options.destinationDirPath), { recursive: true });
    await fs.cp(snapshotDirPath, options.destinationDirPath, { recursive: true, dereference: false, verbatimSymlinks: true, errorOnExist: true, force: false });
    process.stdout.write(`${path.join(options.destinationDirPath, "bin/agent-mail")}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}

function parseOptions(arguments_) {
  const options = {};

  for (let argumentIndex = 0; argumentIndex < arguments_.length; argumentIndex += 2) {
    const flagName = arguments_[argumentIndex];
    const value = arguments_[argumentIndex + 1];

    if (!["--destination", "--snapshot"].includes(flagName) || !value || value.startsWith("--")) throw new Error("Usage: pnpm install:snapshot --destination <absolute directory> [--snapshot <absolute snapshot directory>]");

    const field = flagName === "--destination" ? "destinationDirPath" : "snapshotDirPath";

    if (Object.hasOwn(options, field)) throw new Error(`${flagName} cannot be repeated.`);
    options[field] = value;
  }

  return options;
}
