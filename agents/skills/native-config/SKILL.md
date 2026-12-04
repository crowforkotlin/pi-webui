---
name: native-config
description: Edit the Pi and OMP provider, model, endpoint or settings forms and their native JSON/YAML validation and writes.
---

# Native configuration

1. Locate the scope and file in `server/config.ts` (`ConfigStore.names`, `directory`, `snapshot`) before changing a field. Pi models/settings use JSON; OMP picks existing `models.yml`, `models.yaml`, then `models.json`, and uses `config.yml`/`config.yaml` for global settings and `.omp/config.yml` for project settings. There is no project models file in this editor.
2. Trace the form and payload in `web/app.js` (`providerEditor`, `modelEditor`, `configured`, `settings`). Add fields deliberately to the corresponding projection and patch validators. Keep `patchProvider`, `patchModel`, `applySettings`, `validateProvider` and server protocol lists authoritative. Pi `thinkingLevelMap` and OMP `thinking` are not interchangeable; source-check API/schema changes against the target host version.
3. Preserve untouched fields, omit blank credential inputs, and use explicit `null` only to remove an optional value. Never return saved key/header values to refill the form. Use `checkEndpoint` and a specific confirmation for endpoint/protocol changes. Do not pass browser input into the terminal wizard's probe or shell credential resolver.
4. Keep no-follow reads, opaque revisions, conflict handling and staged replacements; do not add arbitrary file paths, profile changes, or automatic rewrites through symlinks. If provider IDs change, review model-role references explicitly instead of assuming the current save rewrites them.
5. `provider-toggle` manages only the exact string entry in the active profile's global `disabledProviders`. It locks and checks both models and settings revisions but writes only settings, preserving path-specific entries and unrelated fields. Do not show it as the runtime status under project, overlay or path-specific rules.

6. Native OMP settings (`server/native-settings.ts`) separate version-pinned registry metadata from writable scalar rules. Only explicitly reviewed keys may return a validated stored value or accept set/reset. They write only global settings via the ConfigStore revision, lock and snapshot. Preserve the YAML AST edit's refusal of aliases/anchored ancestors.
7. `modelRoles` and `cycleOrder` are editable per file. `modelPresets` capture global-file assignments and a validated explicit thinking level, never rotation or project values. Apply a preset to a running OMP session with OMP's own command rather than claiming a file write changes that session.

When authorized, use disposable YAML and JSON fixtures: exercise stale revisions, unknown field retention, null removal, rejected command references and invalid input, no-follow behavior, and OMP/Pi field differences. A syntax check cannot show whether the host accepted or reloaded a file. Full native schema parity, YAML comments/formatting and desktop `omp-ctl` store compatibility are not promised.
