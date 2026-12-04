---
name: omp-mcp
description: Change the MCP page and native OMP profile-file adapter without contacting MCP servers or exposing native credentials.
---

# OMP MCP configuration

1. Follow `server/mcp-settings.ts`, `GET`/`POST /api/mcp` in `server/extension.ts`, and `web/mcp-settings.js`. The page shows the current profile's `mcp.json`, not aggregated native capability discovery.
2. Only managed, literal HTTP/SSE URLs are editable. For OMP 19.4.1 the exact `auth: {type: apikey}` marker opts out of stored OAuth without adding credentials. Recheck native OAuth resolution and transport policy before expanding allowed fields. Never return raw commands, headers, credential references or URLs from ineligible definitions. Do not add connectivity tests, executable stdio editing, or reload actions.
3. On delete, keep an inactive `{enabled:false}` entry in the original configuration slot. Removing the slot entirely could expose a lower-priority same-name native server. Do not alter native allow/deny lists or enable other servers.
4. Retain private byte snapshots, opaque revisions, bounded reads, approved symlink targets, lock ordering and file checks. Snapshots can contain credentials and are never exposed through the WebUI.

Use disposable profiles when testing. `tests/mcp-settings.test.ts` covers writes and redaction without connecting to servers; `tests/browser_smoke.py` exercises the form in Chromium.
