# Local source and snapshot distribution

This repository uses pnpm workspaces with local `workspace:*` dependencies. Both packages are private. No package needs to exist on a registry, and no registry publishing or release automation is configured.

## Build a clean checkout

Install Node.js 22.23.2 or later with bundled SQLite 3.51.3 or later, plus the pnpm version in the root `packageManager` field. The adapter checks SQLite compatibility when opening storage. Then run:

```sh
pnpm install
pnpm build
pnpm test
```

The build syntax-checks every `.mjs` source file and copies source into each package's `dist` directory. The CLI's executable entrypoint is `packages/cli/dist/index.mjs`. Its core import resolves through the pnpm workspace link. Node.js provides SQLite directly. There are no third-party runtime dependencies.

## Package a snapshot

```sh
pnpm package:snapshot
pnpm package:snapshot --output /absolute/path/to/snapshots
```

Packaging builds local source first, then creates a timestamped directory. The default destination parent is `artifacts/`. A snapshot contains built core and CLI packages, documentation, `bin/agent-inbox`, and `snapshot.json` recording source revision, whether the checkout was dirty, product version, and creation time. A dirty snapshot is allowed and is labeled as such. Build outputs and artifacts are excluded from source control.

The CLI dependency is included inside the snapshot. Relative symbolic links connect the CLI to that core and expose the executable. No symlink points back into the source checkout. Move or copy the directory while preserving relative links, then run its `bin/agent-inbox`. Node.js remains an external prerequisite. The snapshot does not bundle Node.js, credentials, instance manifests, or message storage.

## Install into an explicit directory

```sh
pnpm install:snapshot --destination /absolute/path/to/installation
pnpm install:snapshot --snapshot /absolute/path/to/snapshot --destination /absolute/path/to/installation
/absolute/path/to/installation/bin/agent-inbox version
```

Without `--snapshot`, installation builds and packages current local source first. With it, installation copies that existing snapshot. The destination must not exist. Existing installations are never overwritten. Put the selected installation's `bin` directory on PATH yourself if desired, or use its absolute executable path directly.

This workflow creates local files only. It does not install a service, edit a shell profile, globally install a package, or alter instance storage. To remove an unused snapshot/installation, remove that directory after stopping processes that use it. Keep durable instance manifests and databases separately so removing an installation doesn't delete messages.

## Upgrade and rollback

Build a new snapshot into a new installation directory. Verify it before changing a supervisor or PATH selection. Stop old engine and transport processes gracefully, then start the chosen executable against the intended instance. Stored schema compatibility is checked before opening data. Do not run an unsupported schema through an older executable or manually rewrite its version number.

Changing executable versions is separate from restoring a database backup. An older backup can lose later accepted messages, mutation receipts, and retry history. Treat that as a data rollback with explicit reconciliation, not ordinary crash recovery. This commit uses API version 2 and storage schema 3. Schema-2 executables reject schema-3 storage before mutation, preventing a rollback from ignoring durable holds. This build rejects schema-2 storage unchanged and provides no schema-2 conversion. Use a new instance for adoption, retaining older data with its matching executable. Do not edit the schema marker to bypass this boundary. `instance migrate --input` still creates a separate schema-3 copy from a schema-1 source, and `instance restore --input` creates a quarantined schema-3 copy from a schema-3 backup. Both take explicit source and unused target paths and leave the source intact. Restoration rotates the recovery generation and blocks new acceptance and outgoing dispatch; this release has no command to clear that quarantine. Preserve backups and follow the [offline copy workflow](usage.md#migrate-or-restore-an-offline-copy) and [storage guide](storage.md) before switching the instance used by a process.

Snapshot usability is tested from a temporary isolated installation with absolute executable invocation. Supported deployment claims and measured test conditions belong in the validation evidence. Symbolic links and executable bits require a filesystem that supports them. Windows package installation is not claimed by this snapshot format.
