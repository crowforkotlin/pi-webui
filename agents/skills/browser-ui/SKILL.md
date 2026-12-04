---
name: browser-ui
description: Change navigation, dialogs, themes, localization, responsive layout, icons or safe content rendering in the static WebUI.
---

# Browser UI

- Use `web/index.html`, `web/app.js`, `web/styles.css`, `web/icons.js`, and `web/i18n.js`; use `web/chat.js` specifically for transcript and streaming UI (`web/chat.css` owns layout). Keep served assets and the allowlist in `server/extension.ts` aligned. The UI has no frontend build step.
- Use the existing localized `t`/`label`, HTML escape helper `e`, named SVG icons, and current inputs/dialogs. Keep icons decorative and give icon-only controls a visible label or accessible name. Preserve modal focus restore, keyboard activation, active navigation state and render ordering when route loads overlap.
- `applyTheme` resolves System through `prefers-color-scheme`; language defaults from the browser to English or Simplified Chinese. Theme and language are per listener origin in `localStorage`, not agent config or the tab's key storage. Do not port v78's time-of-day schedule, Evilo's Vue runtime, or ImageToolbox's Android predictive-back behavior. `docs/architecture.md` lists the exact reference locations.
- Preserve `prefers-reduced-motion` and forced-color rules. Keep raw HTML disabled in Markdown, no remote image loading, and restricted external links with no referrer. Escape config, plugin, history and MCP metadata at the render boundary; use the icon registry only with trusted icon names.

- Commit the Chat input and Settings appearance before waiting for the native model catalog or other independent sections. Do not replace an already visible route with a full-page loading card while refreshing it. Keep model and history failures local to their sections and ignore results from detached views. Use the compact settings category rail and grouped rows instead of nested cards.

When authorized to inspect in a browser, check narrow and wide layout, keyboard focus, reduced motion, light/dark/system, English/Chinese language, loading and unavailable data, and refresh/navigation while a response is pending. Use a disposable profile; syntax checks cannot cover visual or accessibility behavior.
