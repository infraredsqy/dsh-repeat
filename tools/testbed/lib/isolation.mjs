// isolation.mjs — 隔离核查：真实用户 home 高危落点（真实 profile 文件、profiles/testbed/、sessions/、guard 日志、DSH_HOME、~/.agents）运行前后快照与差异。
import fs from 'node:fs';
import path from 'node:path';

const REAL_FILE_PROBES = [
  'settings.yaml',
  'profiles/web/cordis.patch.yml',
  'profiles/web/package.json',
  'profiles/headless/cordis.patch.yml',
  'profiles/headless/package.json',
  'profiles/default/cordis.patch.yml',
  'profiles/default/package.json',
  'profiles/testbed/cordis.patch.yml',
  'profiles/testbed/package.json',
  'logs/dsh-gateway-stabilizer-stream.log',
  'logs/dsh-gateway-stabilizer.log',
];

const REAL_DIR_PROBES = [
  'profiles/testbed',
  'sessions',
];

const MAX_DIR_ENTRIES = 5000;

function statProbe(base, rel) {
  const file = path.join(base, rel);
  try {
    const st = fs.statSync(file);
    return { exists: true, kind: st.isDirectory() ? 'dir' : 'file', size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return { exists: false };
  }
}

function dirProbe(dir) {
  let rootStat;
  try {
    rootStat = fs.statSync(dir);
  } catch {
    return { exists: false };
  }
  if (!rootStat.isDirectory()) {
    return { exists: true, kind: 'file', size: rootStat.size, mtimeMs: rootStat.mtimeMs };
  }
  let entryCount = 0;
  let totalSize = 0;
  let maxMtimeMs = rootStat.mtimeMs;
  let truncated = false;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entryCount >= MAX_DIR_ENTRIES) {
        truncated = true;
        break;
      }
      entryCount += 1;
      const full = path.join(cur, entry.name);
      try {
        const st = fs.statSync(full);
        totalSize += st.size;
        if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
        if (entry.isDirectory()) stack.push(full);
      } catch {
        /* entry vanished between readdir and stat */
      }
    }
    if (truncated) break;
  }
  return { exists: true, kind: 'dir', entryCount, totalSize, maxMtimeMs, truncated };
}

function probeDshRoot(snap, base, prefix = '') {
  for (const rel of REAL_FILE_PROBES) snap[`${prefix}${rel}`] = statProbe(base, rel);
  for (const rel of REAL_DIR_PROBES) snap[`${prefix}${rel}/`] = dirProbe(path.join(base, rel));
}

function snapshotRealHome(realHome, opts = {}) {
  const snap = {};
  probeDshRoot(snap, realHome);
  if (opts?.extraDshHome) {
    const resolvedExtra = path.resolve(opts.extraDshHome);
    if (resolvedExtra !== path.resolve(realHome)) {
      probeDshRoot(snap, resolvedExtra, 'DSH_HOME:');
    }
  }
  if (opts?.agentsHome) {
    snap['~/.agents/'] = dirProbe(path.resolve(opts.agentsHome));
  }
  return snap;
}

function diffSnapshots(before, after) {
  const breaches = [];
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  for (const key of keys) {
    const a = before?.[key] ?? { exists: false };
    const b = after?.[key] ?? { exists: false };
    let changed = a.exists !== b.exists || a.kind !== b.kind;
    if (!changed && b.exists) {
      if (b.kind === 'dir') {
        changed =
          a.entryCount !== b.entryCount ||
          a.totalSize !== b.totalSize ||
          a.truncated !== b.truncated ||
          Math.abs((a.maxMtimeMs ?? 0) - (b.maxMtimeMs ?? 0)) > 1;
      } else {
        changed = a.size !== b.size || Math.abs((a.mtimeMs ?? 0) - (b.mtimeMs ?? 0)) > 1;
      }
    }
    if (changed) breaches.push({ probe: key, before: a, after: b });
  }
  return breaches;
}

export { snapshotRealHome, diffSnapshots };
