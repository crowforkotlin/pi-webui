---
name: omp-plugins
description: Change the OMP-native plugin list, install, upgrade, uninstall, settings metadata, or command runner and validation.
---

# OMP plugin management

1. Start from `web/app.js` (`plugins`) and `server/extension.ts` (`/api/plugins`), then `server/plugins.ts`. Compare the adapter's action names with OMP 19.4.1 `src/commands/plugin.ts` and `src/cli/{classify-install-target,plugin-cli}.ts` (see `docs/architecture.md`). Browser `update` maps to native `upgrade`, not `update`; removal is `uninstall`. Use native JSON listing and distinguish npm/Git packages from marketplace entries.
2. Validate each operation and target server-side, including confirmation for writes. Keep target classes and allowed arguments explicit; spawn with argument arrays and no shell. Do not accept arbitrary flags, paths, shell fragments or bare bulk upgrade from a browser request. Details are not permission to return native config secrets. `config-set` accepts only declared non-secret boolean and numeric fields on manageable packages, and uses native `plugin config set`. It writes the global setting; project overrides may prevail. Bound operation output, redact sensitive text and do not expose raw subprocess logs.
3. Confirm which rows are manageable before offering enable/disable, upgrade or uninstall. Enable/disable uses the matching OMP command, not a plugin setting. Marketplace name conflicts remain read-only. Marketplace scope is not general project installation. npm install pins do not pin future upgrades; Git updates follow the recorded ref. Do not promise a reproducible reinstall, automatic terminal reload or support for every native CLI subcommand.

When explicitly authorized, use fixtures and a disposable agent directory. Check native argument mapping, rejected targets, missing confirmation, JSON projections and secret omission before a live mutation. A package install may fetch and run third-party code; do not use the operator's installed package set to test it.
