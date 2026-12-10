#!/usr/bin/env node
/**
 * Replace workspace symlinks under packages/*\/node_modules/@231self with real
 * copies of the package.
 *
 * Why: opencode 2.5.1 loads local `file://` plugins (the TUI part of
 * `@231self/opencode-router`) through a plugin loader that spins at 100% CPU
 * forever inside its synchronous module read when a bare import in the plugin
 * resolves through a workspace symlink (`node_modules/@231self/<pkg>` pointing
 * into the repo). The TUI never finishes loading, so it shows a blank screen.
 * Real copies resolve the same import without the symlink and load normally.
 *
 * `bun install` recreates the symlinks, so this runs from `postinstall` and can
 * be re-run by hand after editing a workspace package (the copies are
 * snapshots; they are not live links):
 *
 *   node scripts/dereference-workspace-links.mjs
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const packagesDir = path.join(root, "packages")
const SKIP = new Set(["node_modules", ".git", "tests", "target", "core"])

function isInsideRepo(target) {
  return target === root || target.startsWith(root + path.sep)
}

function copyPackage(from, to) {
  fs.rmSync(to, { recursive: true, force: true })
  fs.mkdirSync(to, { recursive: true })
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue
    fs.cpSync(path.join(from, entry.name), path.join(to, entry.name), {
      recursive: true,
      dereference: true,
    })
  }
}

function dereference(pkgDir) {
  const scopeDir = path.join(pkgDir, "node_modules", "@231self")
  if (!fs.existsSync(scopeDir)) return
  for (const entry of fs.readdirSync(scopeDir)) {
    const link = path.join(scopeDir, entry)
    let stat
    try {
      stat = fs.lstatSync(link)
    } catch {
      continue
    }
    if (!stat.isSymbolicLink()) continue
    let target
    try {
      target = fs.realpathSync(link)
    } catch {
      continue
    }
    if (!isInsideRepo(target)) continue
    copyPackage(target, link)
    console.log(`[deref] ${path.relative(root, link)} -> copy of ${path.relative(root, target)}`)
  }
}

for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  dereference(path.join(packagesDir, entry.name))
}
