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

Build and verify a snapshot in a new installation directory before changing a supervisor or PATH selection. Use the same build for every process and storage handle. API version 2 now uses storage schema 4. Older builds refuse this schema before they can acquire a lease or block a route they don't understand. The new build refuses ordinary opens of earlier schemas.

Stop all clients, engines, and transport processes. For intact schema 1 or 3 history, run `instance migrate --input` to create a separate schema 4 copy. Migration preserves the schema 3 recovery generation. Verify the target before switching all processes to its manifest, and keep the source stopped. There's no conversion from schema 2. Retain those instances with their matching executables. Never edit a version marker to force compatibility.

An older backup can lack messages, mutation receipts, cancellations, or retry history. Reconcile any history loss before resuming work. Use `instance restore --input` with schema 3 or 4 backups to create a quarantined schema 4 copy with a new recovery generation. Restoration blocks new acceptance and dispatch. No command clears quarantine. Both operations require unused target paths and preserve the source. Follow the [offline copy workflow](usage.md#migrate-or-restore-an-offline-copy) and [storage guide](storage.md#offline-migration-to-schema-4).

Snapshot usability is tested from a temporary isolated installation with absolute executable invocation. Supported deployment claims and measured test conditions belong in the validation evidence. Symbolic links and executable bits require a filesystem that supports them. Windows package installation is not claimed by this snapshot format.
