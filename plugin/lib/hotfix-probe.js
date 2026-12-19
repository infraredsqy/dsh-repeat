import { statSync, readFileSync, readdirSync } from 'node:fs'
import { join as pathJoin } from 'node:path'
import { createRequire } from 'node:module'
import { homedir as osHomedir } from 'node:os'

// v2.1.6 — hotfix field detection (12-08 review Finding 1: the config flag
// drifts from reality when an npx refresh repaints the lib). Probe the real
// dsh-llm-deepseek bytes for the pairing-hotfix marker on first use, cache
// for the session; the config flag is only the fallback for unresolvable libs.
let hotfixProbeState
export function __setHotfixProbe(value) {
  hotfixProbeState = value
}
export function probeHotfixPresence() {
  if (hotfixProbeState !== undefined) return hotfixProbeState
  try {
    hotfixProbeState = probeHotfixPresenceUncached()
  } catch (error) {
    hotfixProbeState = { present: false, resolved: false, error: String(error) }
  }
  return hotfixProbeState
}
function probeHotfixPresenceUncached() {
  const marker = 'dsh-pairing-hotfix'
  let primaryCandidate
  try {
    primaryCandidate = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-llm-deepseek')
  } catch {}
  if (primaryCandidate) {
    try {
      const text = readFileSync(primaryCandidate, 'utf8')
      return { present: text.includes(marker), resolved: true, source: primaryCandidate }
    } catch {}
  }
  const rootSet = new Set()
  const addRoot = (rootDir) => {
    if (typeof rootDir === 'string' && rootDir.length > 0) rootSet.add(rootDir)
  }
  if (process.env.npm_config_cache) addRoot(pathJoin(process.env.npm_config_cache, '_npx'))
  if (process.env.NPM_CONFIG_CACHE) addRoot(pathJoin(process.env.NPM_CONFIG_CACHE, '_npx'))
  if (process.env.LOCALAPPDATA) addRoot(pathJoin(process.env.LOCALAPPDATA, 'npm-cache', '_npx'))
  addRoot(pathJoin(osHomedir(), 'AppData', 'Local', 'npm-cache', '_npx'))
  addRoot(pathJoin(osHomedir(), '.npm', '_npx'))
  const seenCandidates = new Set()
  if (primaryCandidate) seenCandidates.add(primaryCandidate)
  const fallback = []
  for (const rootDir of rootSet) {
    let names = []
    try { names = readdirSync(rootDir) } catch { continue }
    for (const dirName of names) {
      const candidate = pathJoin(rootDir, dirName, 'node_modules', '@deepseek-ai', 'dsh-llm-deepseek', 'lib', 'index.js')
      if (seenCandidates.has(candidate)) continue
      seenCandidates.add(candidate)
      let st
      try { st = statSync(candidate) } catch { continue }
      if (!st.isFile()) continue
      fallback.push({ path: candidate, mtimeMs: st.mtimeMs })
    }
  }
  fallback.sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.path.localeCompare(b.path))
  let best
  for (const item of fallback) {
    let text
    try { text = readFileSync(item.path, 'utf8') } catch { continue }
    const present = text.includes(marker)
    if (best === undefined) {
      best = { present, resolved: true, source: item.path, mtimeMs: item.mtimeMs }
      if (!present) break
      continue
    }
    if (item.mtimeMs < best.mtimeMs) break
    if (!present) {
      best = { present: false, resolved: true, source: item.path, mtimeMs: item.mtimeMs }
      break
    }
  }
  if (best !== undefined) {
    return { present: best.present, resolved: true, source: best.source }
  }
  return { present: false, resolved: false, source: '' }
}
export function resolveHotfixPresent(probe, cfg) {
  if (probe && probe.resolved) return probe.present === true
  return cfg ? cfg.hotfixPresent !== false : true
}
