# OMP WebUI

A local browser interface launched from Oh My Pi (OMP). It works with OMP’s native model configuration, plugin manager and conversation engine.

## Start

From the repository root, use the installed `omp` executable and open the WebUI in a browser, like a local H5 app:

```sh
npm install
npm run dev
```

Keep OMP running and open the complete `WebUI: http://127.0.0.1:3431/#key=…` link printed in its terminal. Use the displayed port if it differs. The `#key=…` fragment authenticates a new tab; do not share it or open `web/index.html` directly. In dev mode, edit files in `web/` and refresh the page to see changes. Restart OMP after edits to `index.ts`, `dev/` or `server/`. If the terminal reports `Reused WebUI`, stop that listener in its owning terminal before restarting dev mode to serve changed assets.

By default this uses your **current OMP profile**: saving a provider or installing a plugin changes that profile. To test configuration writes with a separate profile and a disposable workspace instead (POSIX shell):

```sh
test_workspace=$(mktemp -d)
OMP_SKIP_SETUP=1 npm run dev -- --profile pi-webui-test --cwd "$test_workspace"
```

Use a fresh profile name if you want empty profile state. Chat needs a model configured in that profile; entering a prompt sends it to the selected provider. Dashboard, configuration, backups and plugins do not need a Chat model.

For a first manual check:

1. Open **Settings → Browser preferences** to reach Appearance and change the theme and language. Refresh the same tab and verify both settings persist. Use the browser's device toolbar to check the layout at a phone width.
2. In the test profile, add a provider and a model under **Providers**. Verify the configured model appears in **Models** and the URL appears in **Endpoints**. Edit the model again, then check **Backups** for a snapshot of the previous configuration.
3. With a working model configured, send two short messages in **Chat** and refresh. Open the saved conversation in **Sessions**; hide it, then restore it from **View hidden sessions**.
4. Close the browser tab and reopen the private link: WebUI remains available while its OMP terminal runs. To stop it, run `/pi-webui stop` in that terminal or exit OMP.

### Start manually from OMP

To use an existing workspace, run `omp --extension /absolute/path/to/pi-webui/index.ts` from that workspace. The normal extension does not auto-start. Run one of these commands **inside OMP**, not at the shell:

```text
/pi-webui
/pi-webui --open
/pi-webui --port 3450
/pi-webui stop
```

Open the private URL printed by OMP. Don’t share it: the fragment authenticates the browser to the local service. By default the service checks ports 3431–3440. A configured port starts a new range; change it in **Settings → Service**, then stop and reopen. A second terminal using the same agent directory and workspace reuses a verified listener even if the preferred port has changed. It does not take ownership: closing the original OMP process stops the service. Closing the browser does not.

`/better-custom` remains available as the original terminal provider wizard. When loaded in Pi rather than OMP, the browser supports provider/model configuration, Pi settings, and backups; native Chat, Sessions, Workspaces, Model roles, MCP and Plugins require OMP. OMP 19.4.1 is the reference version. The native tests use Node.js 24 and the `omp` executable on `PATH`.

## Screenshots

Captured from the running extension in Chromium with a disposable OMP profile. Chat uses an isolated loopback streaming provider.

![Light overview with local configuration links and recent conversations](docs/images/dashboard.png)

![Dark settings with OMP category navigation and an editable native setting](docs/images/settings.png)

![Dark native conversation with a single transcript and a bottom composer](docs/images/chat.png)

## Chat and Sessions

The **Chat** input appears before the model catalog; that lookup reports progress next to the selector. The default can be used without waiting for catalog enumeration. In **Chat**, choose a model from the running OMP worker’s catalog or keep the session default, then send a message. OMP streams the response, writes a native JSONL journal, and keeps the history available after you close the browser. **Stop** aborts the active OMP turn. **Edit in a new session** and **Regenerate in a new session** copy text history through the relevant message boundary and leave the original unchanged. Markdown HTML is disabled; code fences receive basic syntax highlighting and remote images are not fetched.

**Sessions** lists browser sessions and readable terminal history across your OMP workspaces. The **Workspace** filter defaults to **All workspaces**, and **Workspaces** summarizes the directories found. Terminal journals and sessions from other workspaces are read-only here: **Continue in a new session** copies text into a browser-owned journal. Browser sessions can be renamed; **Hide from WebUI** does not delete the journal; use **View hidden sessions → Restore session** to put it back in the list. Copied history does not restore file blobs, tool state or original branches. WebUI does not permanently delete journals or artifacts. OMP’s native session picker can delete the sessions it lists. Native journal formats and version assumptions are detailed in [Architecture](docs/architecture.md).

The Chat worker uses a private working directory and a separate profile for each process. It runs without executable tools, extensions or project context and does not import OAuth state, command-backed credentials or custom headers. It rejects prompts starting with `/` or `!` or containing `@` instead of expanding local commands or file mentions. Historical tool call names and textual results appear separately. Prompts and copied history are sent to the selected provider; use a local model if that content must stay on the machine. This process separation is not an OS-level sandbox.

## Configuration and backups

- **Providers** edits custom provider IDs, API protocols, base URLs and authentication. **Enable globally** and **Disable globally** change this profile's native `disabledProviders` list without changing model definitions. Project settings and path-specific rules can still apply. Existing API keys and headers aren’t returned to the browser. Leaving a key blank preserves it; enter a new value to replace it. An existing endpoint, protocol or authentication change requires explicit confirmation because the destination for saved credentials may change.
- **Models** edits configured model IDs, display names, input modalities, context and output limits, reasoning and validated advanced fields. The configured list reads the model file without starting a worker. Select **Load available models** to query the native catalog. **Endpoints** edits provider URLs and per-model overrides; OMP has no independent endpoint registry.
- **Model roles** edits assignments and rotation order in the global or project OMP file. It also saves global-file assignments (and a valid explicit thinking level, if present) as native `modelPresets` entries and can remove them. Use `/modelpreset switch <name>` in OMP to apply a preset to the running terminal. Presets do not include the rotation order. The browser shows the selected file, not the effective values of overlays or runtime flags.
- **Settings → Native OMP settings** groups the OMP 19.4.1 registry metadata into searchable categories. It edits and resets 41 allowlisted boolean, numeric and enum global overrides; other listed settings show metadata and whether a value is set, not the raw value. Project overrides, environment variables and already-running OMP sessions may still affect behavior.
- **MCP servers** reads the current profile’s `mcp.json`, not the merged native discovery result. It does not check names against definitions from other sources. It can add, edit and remove credential-free HTTP/SSE endpoints marked to opt out of OMP’s OAuth lookup. Existing stdio and credential-capable entries are read-only and their command or URL is not exposed. Removing a managed endpoint leaves a disabled entry in the same slot to avoid activating a lower-priority definition with that name. The WebUI does not connect to MCP servers or reload OMP. Changes back up existing bytes privately under `.pi-webui-mcp-backups/`; these backups are not exposed by the browser’s Backups page.
- **Backups** stores local snapshots of native models or settings and restores them under a revision check. Saving, importing, or restoring a change snapshots any existing file before it is replaced; you can also create a snapshot manually. Snapshots may contain credentials. They are stored privately, not encrypted, and are retained until deleted. **Export portable JSON** omits keys and headers. **Import portable JSON** merges a selected scope and does not import `omp-ctl` archives. Review exports before sharing.

OMP model files are global (`models.yml`, `models.yaml`, then legacy `models.json`). Project settings are separate (`.omp/config.yml`). Edits preserve unmodified fields. Provider/model, role/preset and portable import patches may rewrite formatting and comments; the native scalar settings editor edits YAML nodes and retains comments outside the affected value. See [Architecture](docs/architecture.md#config-files-and-the-two-backup-formats) for Pi paths, revisions, and the supported `omp-ctl` links.

## Plugins

**Plugins** lists installed npm and marketplace entries using OMP. Install accepts a package name with an optional exact version or supported tag, or `github:owner/repo#ref`. Update invokes `omp plugin upgrade`; to select a particular version, use Install with a versioned source. Uninstall targets the installed package name, which can differ from the GitHub repository name. The browser asks for confirmation before changing plugins. **Enable plugin** and **Disable plugin** write the native activation state of supported installed packages. Only install code you trust. Marketplace entries are read-only. For supported packages, **Details** displays safe settings metadata and edits declared non-secret boolean and numeric global settings. Project overrides can take precedence. The operation log reports the result, not raw child output; for native diagnostics run the command in a trusted terminal. Reload OMP to activate changes in the terminal.

## Appearance

Use the icon in the top bar to cycle **System**, **Light**, and **Dark**. **Settings → Appearance** also offers **System**, **English**, and **简体中文**. Browser preferences are stored per local origin, so changing the port can reset the selection. System follows the browser’s color scheme and language. The layout adapts to narrow screens and respects reduced-motion preferences. The UI ships the rounded ChillRoundM face (`web/fonts/`, OFL-1.1) and falls back to the system stack.

## Prompts, resources and keybindings

**System prompts** edits the four global Markdown files in the active agent directory: `APPEND_SYSTEM.md`, `RULES.md`, `AGENTS.md` and `SYSTEM.md`. Each save checks the revision read by the browser; the WebUI does not reload a running terminal.

**Skills**, **Agents**, **Hooks**, **Extensions** and **Tools** list the native agent subdirectories (`skills/`, `agents/`, `hooks/pre|post/`, `extensions/`, `tools/`) and edit their files in place. A skill is a directory containing `SKILL.md`; other resources are individual files with the extension shown in the editor. Paths and symlinks outside the agent directory are refused. These pages do not adopt files into an `omp-ctl` store.

**Keybindings** edits the agent `keybindings.yml` (or an existing `.yaml`/`.json` file). It shows action IDs and their chord lists, preserves comments and unknown actions, and writes only the changed block. **Memory** sets the global `memory.backend` override. Both pages report that changes apply to new OMP sessions.

## Development

`index.ts` registers the extension; `server/` contains the HTTP listener and native adapters; `web/` contains static assets and no frontend build step. See the [architecture and reference research](docs/architecture.md) and the [project skills](agents/skills/) for the config, backup, lifecycle, chat/session, plugin, MCP and interface contracts.

```sh
npm test
```

Tests use disposable directories and loopback fixtures. `tests/sessions-workspaces.test.ts` verifies cross-workspace listing, read-only terminal rows and workspace counts. Native Chat and plugin tests skip if `omp` is not installed; the plugin lifecycle test also requires a Linux network namespace, `ip` and `tar`. On Linux, run the suite with only loopback enabled:

```sh
unshare -Urn sh -c 'ip link set lo up && npm test'
```

To drive the actual OMP TUI and Chromium, install `omp`, `tmux`, Python Playwright and its Chromium browser. Add `--screenshots` to regenerate the three images only after the browser test passes.

```sh
unshare -Urn sh -c 'ip link set lo up && exec python -I tests/browser_smoke.py'
```

The browser test uses disposable directories and a local streaming provider; it does not contact a production model. See [runtime evidence](docs/architecture.md#runtime-verification) and the [`omp-ctl` comparison](docs/architecture.md#terminal-and-desktop-reference-evidence).

## Scope and limits

- Configuration editing covers the fields described above, not every OMP option. Editing local or authenticated MCP definitions, workspace administration and `omp-ctl` store archives still requires the native tools. The browser lists OMP models; live provider discovery is still available through `/better-custom`.
- Browser Chat does not execute local tools. Terminal journals can be opened and copied into a new browser session, but the WebUI does not edit or permanently delete them. Private WebUI journals use their own native leases; do not manually open them for writes from a separate terminal while WebUI is using them.
- English, Simplified Chinese and System language are available. Some backend diagnostics and native metadata remain in their original language.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| The page asks for a private link | Use the full URL from the owning terminal. A URL without the fragment does not authenticate a new tab. |
| The listener stopped while the page stayed open | Check the original terminal. A reused listener stops when its owning process exits. |
| Chat has no models | Start from OMP and confirm a model is usable with the browser worker’s supported configuration. Terminal-only OAuth and command-based authentication are not reused. |
| The editor reports a changed configuration | Refresh before resubmitting. Another process may have edited the file. |

MIT
