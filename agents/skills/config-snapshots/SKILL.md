---
name: config-snapshots
description: Change local configuration snapshots, restore/delete behavior, or portable import/export and its credential boundaries.
---

# Configuration snapshots and portable files

- Trace `web/app.js` (`backups`) through `server/extension.ts` and `server/config.ts` (`backups`, `createBackup`, `loadBackup`, `export`, `import`, `execute`). Treat `backup-create`, `backup-restore` and `backup-delete` as opaque-ID operations on private local snapshots, not portable exports. Raw file contents can contain credentials; do not return them through listing or export. Preserve scope, file kind/path, backup ID, and current revision checks. Keep `noNewCommands` on raw restore and snapshot the file being replaced when it differs.
- Portable data has `version: 1` and `scopes`. Keep it as allowlisted provider/model/settings projections; reject keys and headers on import. Merge only the selected scope and check both revisions when changing two files. Preserve untouched data and existing credentials. Review endpoint/protocol changes independently of import confirmation.
- Use `ConfigStore.locks` and `commit` for writes. `commit` snapshots existing files before replacement; it skips snapshots for new files and byte-identical writes. A failed commit can still leave a snapshot. Rollback covers certain write failures, not process crashes or concurrent non-WebUI writers. Local snapshots are not encrypted and are not predecessor or desktop archive files.

If authorized, exercise snapshot create/list/restore/delete, wrong scope or revision, command-reference rejection, portable field projection, and rollback with disposable fixtures. The test pass criteria are file contents and response shape; never print raw snapshots or paste a real portable export into an issue. `docs/architecture.md` compares the formats.
