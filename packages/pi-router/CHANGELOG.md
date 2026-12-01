# Changelog

## 0.1.0 — 2026-12-09

### Added

- Initial release: the `router/auto` virtual model for Pi — hot-reloaded
  `pi-router.json` (legacy `models` / `settings.*` keys lift onto the
  shared config shape), per-turn pool resolution with the shared pricing
  and quality pipelines, the local judge, learned prefill ceilings, and
  the retry contract (one permitted backup, never a replay).
- `/router` commands: `status`, `policy`, `on`/`off`, `pool` (with
  `add`/`remove` and tab completion of catalog model names), `pricing`,
  `quality`, `timing`, `recent`, `explain`, `debug`, and `web`.
- One turn record per agent run in the shared turn log (host `pi`),
  feeding measured unit prices, `/router timing`, and the dashboard's
  consumption chart.
- The local dashboard is the shared OpenCode one — same server, page,
  and JSON builders — fed with Pi records only, with a repository footer.
