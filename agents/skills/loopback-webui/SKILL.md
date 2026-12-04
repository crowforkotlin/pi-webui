---
name: loopback-webui
description: Change /pi-webui startup, loopback port selection, listener reuse, browser launch, request authentication, HTTP routes, or shutdown ownership.
---

# Loopback WebUI

1. Read `index.ts` (`getAgentDir`, `IS_OMP` and `registerWebUI`) and `server/extension.ts` (`startWebUI`, `discover`, `registerWebUI`). Use the host-resolved agent directory; do not substitute a hard-coded profile path. Keep `/better-custom` separate.
2. Keep port validation (`validPort`) separate from the active bound port. Preference changes are for the next start. Match reuse by canonical agent directory and cwd, then verify the timed health challenge with `secureEqual` and `proof`; do not trust port occupancy or a service-name response alone. A returning borrower must not stop the owner. Keep failure and shutdown paths able to close connections, workers and the token's own descriptor.
3. Preserve the fixed asset list, loopback binding, exact host/origin rules, mandatory origin for POST, bounded JSON parser and timing-safe bearer check. Keep the launch secret in the URL fragment and tab `sessionStorage` in `web/app.js`, off query strings, logs and API payloads. Add a fixed HTTP route, not a proxy for arbitrary paths or commands.

`npm run dev` loads `dev/extension.ts` in the real OMP terminal and starts WebUI on the first interactive `session_start`. That listener reads the allowlisted assets from disk on request; normal `/pi-webui` listeners use the startup snapshot. The dev command still uses the host's real profile unless passed `--profile`. Reload the browser after browser asset edits and restart OMP after backend edits.

When explicitly authorized to exercise the listener, use disposable profiles and fake data. Check same/different cwd, port fallback, stale descriptors, owner/borrower stop, shutdown, missing bearer and disallowed origin. `npm run check` only parses `index.ts`; it does not start or verify any listener. There is no claim of remote access, a standalone daemon or lifecycle transfer. See `docs/architecture.md` for the predecessor and current ownership contracts.
