---
name: model-router-setup
description: Install, configure, and verify the published model router for Pi or OpenCode V2. Use for first-time setup, choosing a model pool, or checking an existing router installation.
---

# Set up model routing

Ask which host to configure if unclear. Configure only that host. Check for an existing npm install or checkout plugin first; don't load both. Ask which configured provider/model IDs the user wants to allow, and whether they have a local judge. Never ask for API keys in chat. Use the host's own provider login flow if credentials are missing.

Before changing configuration, show the proposed pool and settings. Preserve unrelated entries and back up any file you edit. Don't send test prompts or restart an active session without permission.

## Pi

1. Inspect `pi list` and `pi --list-models`. Use real provider/model IDs from the catalog, excluding `router/auto` itself. If the extension is missing, run `pi install npm:@231self/pi-model-router`.
2. Configure `pi-router.json` under `$PI_CODING_AGENT_DIR` (default `~/.pi/agent`). For a new file, use the following shape, substituting the user's actual IDs. For an existing file, respect its pool format; don't add a competing top-level model list. For the local judge, expect an OpenAI-compatible server at `http://127.0.0.1:1234/v1` with `judge.model` set to `"auto"`. The router discovers the served model via `GET /v1/models` and classifies via `POST /v1/chat/completions`. Do not register a Pi provider in `models.json` or add the judge to the routing pool just to use it as a classifier. To check discovery without sending a prompt, run `curl -fsS --max-time 5 http://127.0.0.1:1234/v1/models` and check for a nonempty `data` list. If unavailable, ask whether to start the server, use another loopback endpoint, or disable the judge.

   ```json
   { "pool": { "source": "list", "models": ["provider/model-a", "provider/model-b"] }, "default": "provider/model-a", "backup": "provider/model-b", "policy": "cost", "judge": { "enabled": true, "baseURL": "http://127.0.0.1:1234/v1", "model": "auto" } }
   ```

3. Confirm `pi --list-models` shows provider `router` and model `auto`. Start `pi --model router/auto`, or reload Pi and select `router/auto` with `/model`. Check `/router status` and `/router pool`; resolve missing-model warnings before declaring success.

## OpenCode V2

1. Check `opencode --version` (2.3 or later) and `opencode models`. If the router isn't already configured, run `opencode plugin add @231self/opencode-router`. Compaction is a separate, optional plugin.
2. Use `opencode-model-router` if installed; otherwise prefix each CLI command below with `npm exec --package=@231self/opencode-router -- `. Set the approved list first, then select list mode. Substitute actual catalog IDs:

   ```sh
   opencode-model-router config set pool.models '["provider/model-a","provider/model-b"]'
   opencode-model-router config set pool.source list
   opencode-model-router judge probe
   opencode-model-router status
   ```

3. Open `/router` in a fresh OpenCode TUI. If using a development checkout and `tui.js` cannot resolve `@231self/routing-core`, run `bun install` at the checkout root and relaunch the TUI. Restarting only the service doesn't restart the client.

For either host, after the user's next normal turn, `/router explain` should identify the selected model. Distinguish a successful install and pool check from a verified live routing decision.
