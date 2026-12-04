---
name: omp-native-chat
description: Work on OMP native chat streaming, model selection, terminal history, session IDs and forks, or worker cancellation and cleanup.
---

# OMP native chat and sessions

1. Trace `web/chat.js` (`renderChat`, `readEvents`) and `web/app.js` (`sessions`) to `/api/session`, `/api/sessions`, `/api/models` and `/api/chat` in `server/extension.ts`, then the `Sessions` adapter (`server/sessions.ts`). Do not confuse browser NDJSON with native RPC JSONL or the terminal wizard's HTTP discovery.
2. Use the OMP 19.4.1 wire and session sources listed in `docs/architecture.md`. A `prompt` ACK is admission only. Keep request IDs, model/provider lookup, deltas, terminal `prompt_result`, and `session_settled` distinct. Reconcile streamed messages with native persisted history and enforce timeouts, abort and bounded cleanup. Keep a missing browser `done` distinct from successful completion.
3. Use browser-owned writable histories and validate native file paths, header IDs and workspace identity when reading or forking. Session v3 is a tree with related artifacts; do not parse it as a flat transcript or modify terminal history in place. `get_session_lease` is observation only. Preserve hide/restore semantics (only the private marker is changed; the journal stays on disk). Check fork semantics before reusing generic `--resume` or `open_session`.
4. Allowlist browser RPC operations; never expose a raw command channel. Disable tools and unrelated discovery. Use `ConfigStore.workerConfig()` and the worker's field projection, strip nested headers, and keep literal keys in the child environment rather than writing them to temporary profiles. Share the private native WebUI lease directory across workers in one workspace; do not share worker profiles. Treat slash controls, file mentions and shell-capable config as separate hazards. Do not claim OS sandboxing or that historical tool display permits browser tool execution.

If explicitly authorized, exercise streaming, stop, provider/model errors, malformed/partial frames, fork/edit/regenerate, ownership and shutdown in a disposable agent directory. Synthetic protocol tests do not demonstrate a native model call, and a real model call may send prompts to its provider.
