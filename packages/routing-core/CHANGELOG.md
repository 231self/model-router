# Changelog

## 0.1.0 — 2026-12-09

### Added

- Initial release, extracted from `@231self/opencode-router` so the Pi
  extension can depend on the engine without pulling the OpenCode host
  adapter: `judge.js`, `wasm.js` (with `dist/core.wasm`), `pricing.js`,
  `quality.js`, `pool.js`, `web.js` + `web-data.js` with the `web/`
  dashboard assets, and `format.js` (duration, path, and timing-section
  formatters shared by every host's commands).
- Host-neutral by construction: depends only on
  `@231self/opencode-shared`, contains no host hooks, TUI, or CLI.
