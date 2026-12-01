/**
 * Report formatting shared by every host adapter: durations, short paths,
 * and the timing section. Split out of the OpenCode status builder so the
 * Pi commands and the CLI render the same numbers the same way without
 * importing host-specific code.
 */
import os from "node:os"

import { section } from "@231self/opencode-shared/format.js"

/** `950ms` under a second, `1.5s` above — the TUI's duration format. */
export function formatMilliseconds(value) {
  const milliseconds = Number(value) || 0
  if (milliseconds >= 1000) return `${(milliseconds / 1000).toFixed(1)}s`
  return `${Math.round(milliseconds)}ms`
}

/** A path under the home directory as `~/…`. */
export function shortPath(value) {
  const text = String(value ?? "")
  const home = os.homedir()
  return home && text.startsWith(home) ? `~${text.slice(home.length)}` : text
}

/** The judge/model/tools/turn timing block, or null when nothing was recorded. */
export function formatTiming(summary) {
  if (!summary?.count) return null
  const share = (value) => `${Math.round((Number(value) || 0) * 100)}%`
  const average = summary.averages
  return section("timing", [
    ["local judge", `${formatMilliseconds(average.judgeMs)} (${share(summary.shares.judge)})`],
    ["remote model", `${formatMilliseconds(average.modelMs)} (${share(summary.shares.model)})`],
    ["tools/other", `${formatMilliseconds(average.toolMs)} (${share(summary.shares.tools)})`],
    ["turn", `${formatMilliseconds(average.turnMs)} (last ${summary.count})`],
  ]).join("\n")
}
