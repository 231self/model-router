export const VERSION = "0.7.4"

// The core ABI travels with the engine package; re-exported so the TUI,
// CLI, and debug view can keep reading it from the version module.
export { ABI_VERSION } from "@231self/routing-core/version.js"
