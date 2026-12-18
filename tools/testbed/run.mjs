#!/usr/bin/env node
/**
 * run.mjs — 本地真 DSH 测试台单入口。
 *
 * 用真实 DSH（版本钉死 0.3.0-rc.3，不符即明确失败）headless 跑一个健康工具
 * 回合：模型与网关替换为本仓的本地 OpenAI 兼容假模型（fake-model.mjs，固定
 * seed、零抖动），每次运行使用完全隔离的 DSH home、profile、用户目录与工作
 * 目录；插件从 `npm pack` 打包产物经 `dsh plugin add` 安装（真实安装路径，
 * 不挂源码目录）。
 *
 * A/B 两臂其余配置逐字节一致，唯一差异：
 *   enabled  — 插件安装并启用；
 *   disabled — 同一安装，仅 env TLG_DISABLE=1（插件自带 v2.3.0 A/B 总开关，
 *              apply() 变 no-op）。
 * 可选第三臂 prefix（--arms enabled,disabled,prefix）：安装指定 git 修订打包
 * 的插件 tgz（--plugin-tgz），用于把已知会误报的旧版当作检测器的阳性对照。
 *
 * 采集：DSH 发出的每个模型请求（假模型落盘）、最终模型可见请求、headless
 * NDJSON 事件流与 stderr、DSH 会话记录 JSONL、插件观测日志、进程退出码。
 * 汇总为结构化观察结果；--json 时打印到 stdout（人类日志走 stderr）。
 *
 * 隔离核查：对真实用户 home 的高危落点（真实 profile 文件、插件 stream 日志）
 * 在运行前后各记一次 exists/size/mtimeMs 快照并比对，任何变化即报告为
 * isolation breach。
 *
 * 用法：node tools/testbed/run.mjs --scenario healthy [--json]
 *       [--out <dir>] [--arms enabled,disabled] [--plugin-tgz <path>]
 *       [--dsh <installDir>] [--timeout-ms N]
 * 退出码 0 = 测试台自身运行成功（版本钉死通过、两臂安装与回合完成、产物齐
 * 全）；A/B 观察差异是数据，不影响退出码。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const PLUGIN_DIR = path.join(REPO_ROOT, 'plugin');
const DSH_VERSION_PIN = '0.3.0-rc.3';
const DEFAULT_DSH_DIR = String.raw`C:\Users\inf_NAS\AppData\Roaming\npm\node_modules\@deepseek-ai\dsh`;
const TASK_TEXT = 'Read the file fixture.txt in the current workspace and report its size in bytes.';
const FIXTURE_TEXT = [
  'testbed healthy-round fixture — deterministic content for @local/tool-ledger-guard A/B.',
  'The watchdog receipt is expected to name this read as settled-but-unseen when it misfires;',
  'the model-visible request and the session log must prove the result was settled and visible.',
].join('\n');
const ARMS = ['enabled', 'disabled'];

// ---------------------------------------------------------------- 参数与基础

const argv = process.argv.slice(2);
function flag(name, fallback) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}
function hasFlag(name) {
  return argv.includes(name);
}

const scenario = flag('--scenario', '');
if (scenario !== 'healthy') {
  console.error(`run.mjs: --scenario healthy is required (got ${JSON.stringify(scenario)}); only the healthy scenario exists.`);
  process.exit(2);
}
const asJson = hasFlag('--json');
const arms = (flag('--arms', ARMS.join(',')) ?? '').split(',').map((s) => s.trim()).filter(Boolean);
for (const arm of arms) {
  if (!ARMS.includes(arm) && arm !== 'prefix') {
    console.error(`run.mjs: unknown arm ${JSON.stringify(arm)}; known: ${ARMS.join(',')},prefix`);
    process.exit(2);
  }
}
const dshDir = path.resolve(flag('--dsh', process.env.DSH_TESTBED_DSH ?? DEFAULT_DSH_DIR));
const timeoutMs = Number.parseInt(flag('--timeout-ms', '180000'), 10);
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const runRoot = path.resolve(flag('--out', path.join(REPO_ROOT, '.tmp', 'testbed', `${stamp}-${scenario}`)));

const dshBin = path.join(dshDir, 'lib', 'bin.js');
if (!fs.existsSync(dshBin)) {
  fail(`dsh install not found: ${dshBin} (pass --dsh <dir>)`, 2);
}

function log(message) {
  process.stderr.write(`[testbed] ${message}\n`);
}
function fail(message, code = 1) {
  process.stderr.write(`[testbed] FAIL: ${message}\n`);
  process.exit(code);
}

async function main() {
  const t0 = Date.now();
  fs.mkdirSync(runRoot, { recursive: true });
  log(`run root: ${runRoot}`);

  // ---- 1. 版本门禁：真实 DSH，钉死版本，不符即明确失败 -------------------
  const versionOut = await runCapture(process.execPath, [dshBin, '--version'], { timeoutMs: 30000, label: 'dsh --version' });
  const dshVersion = versionOut.stdout.trim();
  if (versionOut.code !== 0) fail(`dsh --version exited ${versionOut.code}: ${versionOut.stderr.trim() || versionOut.stdout.trim()}`);
  if (dshVersion !== DSH_VERSION_PIN) {
    fail(`dsh version mismatch: need ${DSH_VERSION_PIN}, found ${dshVersion} at ${dshDir} — refusing to run (spec pins the runtime)`, 2);
  }
  log(`dsh ${dshVersion} at ${dshDir}`);

  // ---- 2. 打包插件（真实安装路径的输入） ---------------------------------
  const pluginTgzProvided = hasFlag('--plugin-tgz');
  let pluginTgz = flag('--plugin-tgz', null);
  let pluginMeta = null;
  if (pluginTgz) {
    pluginTgz = path.resolve(pluginTgz);
    if (!fs.existsSync(pluginTgz)) fail(`--plugin-tgz not found: ${pluginTgz}`);
    pluginMeta = readJsonSafe(path.join(PLUGIN_DIR, 'package.json')) ?? { note: 'tgz built elsewhere; repo package.json shown for reference' };
  } else {
    const packed = await packPlugin();
    pluginTgz = packed.tgz;
    pluginMeta = packed.meta;
  }
  log(`plugin artifact: ${pluginTgz}`);

  // ---- 3. 真实 home 快照（运行前） ---------------------------------------
  const realHome = path.join(os.homedir(), '.dsh');
  const before = snapshotRealHome(realHome);

  // ---- 4. A/B 两臂 ---------------------------------------------------------
  const results = {};
  const durations = {};
  for (const arm of arms) {
    const tArm = Date.now();
    results[arm] = await runArm(arm, {
      pluginTgz,
      dshDir,
      dshVersion,
      timeoutMs,
      fixtureText: FIXTURE_TEXT,
      taskText: TASK_TEXT,
    });
    durations[arm] = { wallMs: Date.now() - tArm };
    log(`arm ${arm}: wall ${durations[arm].wallMs}ms, headless exit ${results[arm].headless.exitCode}`);
  }

  // ---- 5. 隔离核查（运行后） ---------------------------------------------
  const after = snapshotRealHome(realHome);
  const breaches = diffSnapshots(before, after);

  // summary.plugin 的版本口径：installedVersion 从各臂安装后的 profile
  // node_modules 回读（实际安装产物）；--plugin-tgz 模式下仓库 package.json
  // 只是参考值，移入 repoReference 并注明，避免被误读为装了当前版。
  const installedVersions = [...new Set(arms.map((a) => results[a]?.install?.installedVersion).filter(Boolean))];
  const pluginSection = {
    tgz: pluginTgz,
    installedVersion: installedVersions.length <= 1 ? (installedVersions[0] ?? null) : installedVersions,
    versionSource: 'read back from each arm profile node_modules/@local/tool-ledger-guard/package.json after `dsh plugin add`',
  };
  if (pluginTgzProvided) {
    pluginSection.repoReference = pluginMeta;
    pluginSection.repoReferenceNote = 'tgz built elsewhere — repo plugin/package.json shown for reference only, not what was installed';
  } else {
    Object.assign(pluginSection, pluginMeta);
  }

  const summary = {
    scenario,
    dsh: { dir: dshDir, version: dshVersion, bin: dshBin },
    plugin: pluginSection,
    arms: results,
    isolation: {
      realDshHome: realHome,
      probeCount: Object.keys(after).length,
      breaches,
      verdict: breaches.length === 0 ? 'clean' : 'BREACHED',
    },
    durations: { ...durations, totalMs: Date.now() - t0 },
    runRoot,
  };
  fs.writeFileSync(path.join(runRoot, 'summary.json'), JSON.stringify(summary, null, 2));

  const allCompleted = arms.every((arm) => results[arm].headless.completed === true);
  if (!allCompleted) fail(`not all arms completed their healthy round: ${arms.map((a) => `${a}=${results[a].headless.completed}`).join(' ')}`);

  if (asJson) process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  else {
    for (const arm of arms) {
      const r = results[arm];
      process.stderr.write(`\n=== arm ${arm} ===\n`);
      process.stderr.write(`headless exit=${r.headless.exitCode} completed=${r.headless.completed} session=${r.headless.sessionId}\n`);
      process.stderr.write(`final request: ${r.finalRequest?.final?.file ?? '(none)'}\n`);
      process.stderr.write(`watchdog receipt injection: ${r.analysis.receiptInFinalRequest} — ${r.analysis.falseAlarmVerdict}\n`);
      process.stderr.write(`receipt-named items visibility: ${JSON.stringify(r.analysis.receiptItems)}\n`);
      process.stderr.write(`plugin injections in final request: ${JSON.stringify(r.analysis.pluginInjectionsFinal.map((h) => h.markers))}\n`);
      process.stderr.write(`session proof: ${JSON.stringify(r.analysis.sessionProof)}\n`);
    }
    process.stderr.write(`\nisolation: ${summary.isolation.verdict} (${summary.isolation.probeCount} probes) — details in ${path.join(runRoot, 'summary.json')}\n`);
  }
}

// ---------------------------------------------------------------- 工具函数

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** npm pack 插件目录；返回 tgz 绝对路径与 package.json 元数据。 */
async function packPlugin() {
  const pkg = readJsonSafe(path.join(PLUGIN_DIR, 'package.json'));
  if (!pkg) fail(`plugin package.json unreadable at ${PLUGIN_DIR}`);
  const dest = path.join(runRoot, 'pkg');
  fs.mkdirSync(dest, { recursive: true });
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  let code, stdout, stderr;
  if (fs.existsSync(npmCli)) {
    ({ code, stdout, stderr } = await runCapture(process.execPath, [npmCli, 'pack', PLUGIN_DIR, '--pack-destination', dest], { timeoutMs: 120000, label: 'npm pack plugin' }));
  } else {
    ({ code, stdout, stderr } = await runCapture('npm.cmd', ['pack', PLUGIN_DIR, '--pack-destination', dest], { timeoutMs: 120000, label: 'npm pack plugin', shell: true }));
  }
  if (code !== 0) fail(`npm pack failed: ${stderr.trim() || stdout.trim()}`);
  const name = stdout.trim().split(/\r?\n/).filter(Boolean).pop();
  const tgz = path.join(dest, name);
  if (!fs.existsSync(tgz)) fail(`npm pack reported ${name} but the file is missing`);
  return { tgz, meta: { name: pkg.name, version: pkg.version, packedAs: name } };
}

/** 每个子进程统一 windowsHide:true（桌面纪律）。 */
function runCapture(exe, args, { timeoutMs: timeout = 60000, label = exe, cwd, env, shell = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn(exe, args, { cwd, env, shell, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      stderr += `\n[testbed] ${label} timed out after ${timeout}ms (killed)`;
    }, timeout);
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${error.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** 流式跑一条命令，stdout 逐行回调（供 NDJSON 事件流落盘）。 */
function runStreaming(exe, args, { timeoutMs: timeout = 180000, label = exe, cwd, env, onStdoutLine, onStderrChunk } = {}) {
  return new Promise((resolve) => {
    const child = spawn(exe, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdoutBuf = '';
    let stderrAll = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeout);
    child.stdout.on('data', (d) => {
      stdoutBuf += d;
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (onStdoutLine) onStdoutLine(line);
      }
    });
    child.stderr.on('data', (d) => {
      stderrAll += d;
      if (onStderrChunk) onStderrChunk(d);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stderr: `${stderrAll}\n${error.message}`, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (stdoutBuf.length > 0 && onStdoutLine) onStdoutLine(stdoutBuf);
      resolve({ code, stderr: stderrAll, timedOut });
    });
  });
}

const REAL_PROBES = [
  'settings.yaml',
  'profiles/web/cordis.patch.yml',
  'profiles/web/package.json',
  'profiles/headless/cordis.patch.yml',
  'profiles/headless/package.json',
  'profiles/default/cordis.patch.yml',
  'profiles/default/package.json',
  'logs/tool-ledger-guard-stream.log',
];

function statProbe(base, rel) {
  const file = path.join(base, rel);
  try {
    const st = fs.statSync(file);
    return { exists: true, size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return { exists: false };
  }
}

function snapshotRealHome(realHome) {
  const snap = {};
  for (const rel of REAL_PROBES) snap[rel] = statProbe(realHome, rel);
  return snap;
}

function diffSnapshots(before, after) {
  const breaches = [];
  for (const key of Object.keys(after)) {
    const a = before[key];
    const b = after[key];
    const changed =
      a.exists !== b.exists ||
      (b.exists && (a.size !== b.size || Math.abs(a.mtimeMs - b.mtimeMs) > 1));
    if (changed) breaches.push({ probe: key, before: a, after: b });
  }
  return breaches;
}

// ---------------------------------------------------------------- 一臂执行

async function runArm(arm, { pluginTgz, dshDir, dshVersion, timeoutMs: timeout, fixtureText, taskText }) {
  const armDir = path.join(runRoot, `arm-${arm}`);
  const dshHome = path.join(armDir, 'dsh-home');
  const profileDir = path.join(dshHome, 'profiles', 'testbed');
  const workspace = path.join(armDir, 'workspace');
  const homeDir = path.join(armDir, 'home');
  const outDir = path.join(armDir, 'out');
  const storeDir = path.join(armDir, 'pnpm-store');
  for (const dir of [dshHome, profileDir, workspace, homeDir, outDir, storeDir]) fs.mkdirSync(dir, { recursive: true });

  const fixturePath = path.join(workspace, 'fixture.txt');
  fs.writeFileSync(fixturePath, fixtureText);

  // 隔离 env：DSH_HOME 换 home；USERPROFILE/HOME 重定向让 os.homedir()（含
  // 插件 stream 日志 ~/.dsh/logs/...）落进臂内。pnpm store 由 dsh 的包操作
  // 自带沙箱管理（实测落在 OS 临时目录下），不在真实用户 profile 内。
  const isolatedEnv = {
    ...process.env,
    DSH_HOME: dshHome,
    DSH_AGENTS_HOME: path.join(homeDir, '.agents'),
    USERPROFILE: homeDir,
    HOME: homeDir,
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
  };
  if (arm === 'disabled' || arm === 'prefix-disabled') isolatedEnv.TLG_DISABLE = '1';
  if (arm === 'prefix') {
    // 阳性对照臂：安装的旧版插件没有 TLG_DISABLE 之外的差异。
    delete isolatedEnv.TLG_DISABLE;
  }

  const result = {
    arm,
    dirs: { armDir, dshHome, profileDir, workspace, isolatedHome: homeDir },
    fixture: fixturePath,
    fakeModel: null,
    install: null,
    profilePatch: null,
    headless: { exitCode: null, completed: false, sessionId: null, finalReason: null, answer: null },
    sessionLog: null,
    streamLog: null,
    finalRequest: null,
    analysis: null,
  };

  try {
    // ---- 假模型 ----------------------------------------------------------
    const model = await startFakeModel({ outDir: path.join(outDir, 'model'), fixturePath, portFlag: '--port 0', timeoutMs: 15000 });
    result.fakeModel = { pid: model.pid, port: model.port, url: model.url, log: model.logPath };
    try {
      // ---- 隔离 profile --------------------------------------------------
      writeProfile(profileDir, { port: model.port });
      result.profilePatch = path.join(profileDir, 'cordis.patch.yml');

      // ---- 插件安装（真实安装路径：dsh plugin add <打包产物>） ------------
      // CLI `dsh plugin add` 只做包操作（依赖写入 profile package.json）；
      // 服务侧 installBundle 在包操作后还会做 selectBundle(enable)——把
      // bundle 名追加进 dsh.profile.bundles（插入 bundles 列表末尾）。这里
      // 按同样的规则补上这一步；插件的挂载行不改 profile patch——它与
      // 其他 bundle 一样由自带 cordis.patch.yml 层在启动时装载。
      const install = await runCapture(process.execPath, [path.join(dshDir, 'lib', 'bin.js'), 'plugin', '--profile', 'testbed', 'add', pluginTgz], {
        timeoutMs: Math.max(timeout, 120000),
        label: 'dsh plugin add',
        cwd: armDir,
        env: isolatedEnv,
      });
      fs.writeFileSync(path.join(outDir, 'install.log'), `$ node ${dshDir}\\lib\\bin.js plugin --profile testbed add ${pluginTgz}\nexit=${install.code}\n--- stdout ---\n${install.stdout}\n--- stderr ---\n${install.stderr}\n`);
      result.install = { exitCode: install.code, log: path.join(outDir, 'install.log') };
      if (install.code !== 0) {
        result.install.error = (install.stderr || install.stdout).trim().slice(0, 2000);
        return result;
      }
      // 断言包操作真的进了 profile（依赖 + 装好的 bundle 自带挂载层）。
      const profilePkgPath = path.join(profileDir, 'package.json');
      const profilePkg = readJsonSafe(profilePkgPath);
      const installedDir = path.join(profileDir, 'node_modules', '@local', 'tool-ledger-guard');
      const installedPkg = readJsonSafe(path.join(installedDir, 'package.json'));
      const bundleLayerFile = path.join(installedDir, 'cordis.patch.yml');
      result.install.wroteDependency = Boolean(profilePkg?.dependencies?.['@local/tool-ledger-guard']);
      result.install.bundleLayerPackaged = fs.existsSync(bundleLayerFile) && Boolean(installedPkg?.dsh?.bundle?.patch);
      result.install.bundleLayerHasInsertRow = fs.existsSync(bundleLayerFile)
        && fs.readFileSync(bundleLayerFile, 'utf8').includes('tool-ledger-guard');
      result.install.installedVersion = installedPkg?.version ?? null;
      if (!result.install.wroteDependency || !result.install.bundleLayerPackaged || !result.install.bundleLayerHasInsertRow) {
        result.install.error = 'install exited 0 but profile artifacts are incomplete';
        return result;
      }
      // selectBundle(enable)：bundle 名追加到 bundles 列表末尾（服务同规则）。
      if (!Array.isArray(profilePkg.dsh.profile.bundles)) profilePkg.dsh.profile.bundles = [];
      if (!profilePkg.dsh.profile.bundles.includes('@local/tool-ledger-guard')) {
        profilePkg.dsh.profile.bundles.push('@local/tool-ledger-guard');
        fs.writeFileSync(profilePkgPath, `${JSON.stringify(profilePkg, null, 2)}\n`);
      }
      result.install.bundleListed = profilePkg.dsh.profile.bundles.includes('@local/tool-ledger-guard');

      // ---- headless 健康回合 ---------------------------------------------
      const eventsFile = fs.openSync(path.join(outDir, 'headless-events.jsonl'), 'w');
      const stderrFile = fs.openSync(path.join(outDir, 'headless-stderr.log'), 'w');
      const cmd = [path.join(dshDir, 'lib', 'bin.js'), '--profile', 'testbed', '--json', taskText];
      fs.writeFileSync(path.join(outDir, 'headless-cmd.txt'), `cwd=${workspace}\n$ node ${cmd.join(' ')}\nTLG_DISABLE=${isolatedEnv.TLG_DISABLE ?? '(unset)'}\n`);
      const headless = await runStreaming(process.execPath, cmd, {
        timeoutMs: timeout,
        label: 'dsh headless',
        cwd: workspace,
        env: isolatedEnv,
        onStdoutLine: (line) => {
          fs.writeSync(eventsFile, `${line}\n`);
          const event = parseJsonLine(line);
          if (event?.type === 'session') result.headless.sessionId = event.sessionId ?? event.session?.id ?? result.headless.sessionId;
          if (event?.type === 'final') {
            result.headless.finalReason = event.reason?.kind ?? null;
            result.headless.answer = typeof event.text === 'string' ? event.text : event.answer ?? null;
            const sid = event.sessionId ?? event.sessionId?.id ?? null;
            if (sid) result.headless.sessionId = result.headless.sessionId ?? sid;
          }
        },
        onStderrChunk: (d) => fs.writeSync(stderrFile, d),
      });
      fs.closeSync(eventsFile);
      fs.closeSync(stderrFile);
      result.headless.exitCode = headless.code;
      result.headless.timedOut = headless.timedOut;
      result.headless.completed = headless.code === 0 && result.headless.finalReason === 'completed';

      // ---- 采集：会话记录 / 插件观测日志 ---------------------------------
      result.sessionLog = captureSessionLog(dshHome, result.headless.sessionId, outDir);
      result.streamLog = captureOptional(
        path.join(homeDir, '.dsh', 'logs', 'tool-ledger-guard-stream.log'),
        path.join(outDir, 'tool-ledger-guard-stream.log'),
      );

      // ---- 分析 ------------------------------------------------------------
      result.finalRequest = analyzeRequests(path.join(outDir, 'model'));
      result.analysis = analyzeArm(result, fixturePath);
    } finally {
      await stopFakeModel(model);
    }
  } catch (error) {
    result.error = String(error?.stack ?? error);
  }
  return result;
}

// ---------------------------------------------------------------- 假模型管理

async function startFakeModel({ outDir, fixturePath, timeoutMs }) {
  fs.mkdirSync(outDir, { recursive: true });
  const logPath = path.join(outDir, 'fake-model.log');
  const logStream = fs.createWriteStream(logPath, { flags: 'a' });
  const child = spawn(process.execPath, [path.join(HERE, 'fake-model.mjs'), '--port', '0', '--out', outDir, '--fixture', fixturePath], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(logStream, { end: false });
  child.stderr.pipe(logStream, { end: false });
  const startedAt = Date.now();
  const info = await new Promise((resolve, reject) => {
    const onData = (d) => {
      for (const line of d.toString().split(/\r?\n/)) {
        const event = parseJsonLine(line);
        if (event?.event === 'listen') {
          cleanup();
          resolve(event);
          return;
        }
      }
    };
    const onExit = (code) => {
      cleanup();
      reject(new Error(`fake-model exited early (code=${code}); log: ${logPath}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.stderr.off('data', onData);
      child.off('close', onExit);
    };
    const timer = setTimeout(() => {
      cleanup();
      child.kill();
      reject(new Error(`fake-model did not report listen within ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('close', onExit);
    child.on('error', (error) => {
      cleanup();
      reject(error);
    });
    if (Date.now() - startedAt > timeoutMs) {
      cleanup();
      reject(new Error('fake-model start timeout'));
    }
  });
  return { child, pid: child.pid, port: info.port, url: info.url, logPath };
}

async function stopFakeModel(model) {
  if (!model?.child) return;
  const child = model.child;
  await new Promise((resolve) => {
    child.once('close', resolve);
    child.kill();
    setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      resolve();
    }, 3000);
  });
}

// ---------------------------------------------------------------- profile

const PROFILE_PKG = {
  name: 'dsh-profile-testbed',
  private: true,
  dependencies: {},
  dsh: {
    profile: {
      bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'],
      patchReload: 'startup',
    },
  },
};

const PROFILE_WORKSPACE = ['packages:', '  - .', 'nodeLinker: hoisted', 'autoInstallPeers: false', ''].join('\n');

/**
 * 隔离 profile：包结构克隆自随版 headless 模板（同样的 bundles 与 workspace
 * 形状），patch 层写入本测试台的假模型 provider 与默认模型路由；插件行由
 * `dsh plugin add` 把 bundle patch 的 insert 合并进来。
 */
function writeProfile(profileDir, { port }) {
  fs.writeFileSync(path.join(profileDir, 'package.json'), `${JSON.stringify(PROFILE_PKG, null, 2)}\n`);
  fs.writeFileSync(path.join(profileDir, 'pnpm-workspace.yaml'), PROFILE_WORKSPACE);
  const patch = [
    '# testbed isolated profile patch — generated by tools/testbed/run.mjs.',
    '# Model provider is a localhost-only fake (fake-model.mjs); no external',
    '# traffic exists because the only provider route points at 127.0.0.1.',
    '- id: llm-pi-ai',
    "  name: '@deepseek-ai/dsh-llm-pi-ai'",
    '  config:',
    '    providers:',
    '      testbed-fake:',
    '        displayName: Testbed Fake',
    '        api: openai-completions',
    `        baseURL: http://127.0.0.1:${port}/v1`,
    '        headers:',
    '          Authorization: Bearer testbed-local',
    '        models:',
    '          - id: testbed-1',
    '            name: Testbed 1',
    '            contextWindow: 1000000',
    '            maxTokens: 16384',
    '            input: [text]',
    '- id: agent-default-model',
    '  config:',
    '    provider: testbed-fake',
    '    model: testbed-1',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), patch);
}

// ---------------------------------------------------------------- 采集与分析

function parseJsonLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/** 在隔离 home 里定位会话日志（.jsonl.zstd 帧 / .jsonl 明文）并解码拷进 out/。 */
function captureSessionLog(dshHome, sessionId, outDir) {
  const hits = [];
  walk(dshHome, (file) => {
    const name = path.basename(file);
    if (!name.endsWith('.jsonl.zstd') && !name.endsWith('.jsonl')) return;
    if (sessionId && !file.includes(sessionId)) return;
    hits.push(file);
  });
  if (hits.length === 0) return null;
  const src = hits.sort().pop();
  const dest = path.join(outDir, `session-${sessionId ?? path.basename(src).replace(/\.zstd$/, '')}.jsonl`);
  fs.writeFileSync(dest, decodeSessionLog(src));
  return { source: src, copied: dest, compressed: src.endsWith('.zstd'), candidates: hits.length };
}

/**
 * 会话存储是「独立 zstd 帧的拼接：一帧 header 行 + 每个 append 批次一帧」
 * （Node 内置 Zstandard API 默认级别写出）。按 magic number 切帧，逐帧
 * zstdDecompressSync 后按字节拼接，得到原始 JSONL 明文。
 */
function decodeSessionLog(file) {
  const bytes = fs.readFileSync(file);
  if (!file.endsWith('.zstd')) return bytes.toString('utf8');
  const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]); // 0xFD2FB528 little-endian
  const starts = [];
  for (let i = 0; i <= bytes.length - 4; i++) {
    if (bytes[i] === MAGIC[0] && bytes[i + 1] === MAGIC[1] && bytes[i + 2] === MAGIC[2] && bytes[i + 3] === MAGIC[3]) starts.push(i);
  }
  const parts = [];
  for (let k = 0; k < starts.length; k++) {
    const end = k + 1 < starts.length ? starts[k + 1] : bytes.length;
    parts.push(zlib.zstdDecompressSync(bytes.subarray(starts[k], end)));
  }
  return Buffer.concat(parts).toString('utf8');
}

function walk(root, visit) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) walk(full, visit);
    else if (entry.isFile()) visit(full);
  }
}

function captureOptional(src, dest) {
  if (!fs.existsSync(src)) return { present: false, expectedAt: src };
  fs.copyFileSync(src, dest);
  return { present: true, source: src, copied: dest };
}

/** 从假模型采集目录读出请求清单与最终 agent 请求（标题等旁路请求不算）。 */
function analyzeRequests(modelDir) {
  const index = [];
  const indexFile = path.join(modelDir, 'requests.jsonl');
  if (fs.existsSync(indexFile)) {
    for (const line of fs.readFileSync(indexFile, 'utf8').split(/\r?\n/)) {
      const event = parseJsonLine(line);
      if (event) index.push(event);
    }
  }
  const requestFiles = fs.readdirSync(modelDir).filter((f) => /^req-\d+-request\.json$/.test(f)).sort();
  // 最终模型可见请求 = 最后一条 agent 请求（工具调用或收尾轮）；标题等旁路
  // 请求排除在 A/B 分析之外，只作 informational。
  const lastAgent = [...index].reverse().find((entry) => entry.kind === 'agent');
  let final = null;
  if (lastAgent) {
    const file = path.join(modelDir, `req-${String(lastAgent.n).padStart(3, '0')}-request.json`);
    final = { file, index: lastAgent.n, body: readJsonSafe(file), kind: 'agent' };
  } else if (requestFiles.length > 0) {
    const lastFile = requestFiles[requestFiles.length - 1];
    final = { file: path.join(modelDir, lastFile), index: requestFiles.length - 1, body: readJsonSafe(path.join(modelDir, lastFile)), kind: 'last-file-fallback' };
  }
  return { index, count: requestFiles.length, final };
}

const RECEIPT_MARKERS = [
  { id: 'receipt-marker', pattern: /\[tlg-receipt:(call|msg):/ },
  { id: 'receipt-header', pattern: /\[tool-ledger-guard\] settlement receipt/ },
];

function scanMessages(body, label) {
  const hits = [];
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  messages.forEach((message, index) => {
    const text = messageTextOf(message);
    const found = [];
    for (const marker of RECEIPT_MARKERS) if (marker.pattern.test(text)) found.push(marker.id);
    if (text.includes('[tlg-declaration-notice]')) found.push('declaration-notice');
    if (/\[tool-ledger-guard\] replayed:/.test(text)) found.push('replay-banner');
    if (found.length > 0) hits.push({ index, role: message.role, markers: found, excerpt: excerptAround(text, found) });
  });
  return { where: label, hits, any: hits.length > 0 };
}

function messageTextOf(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('\n');
  return '';
}

function excerptAround(text, markers) {
  const marker = markers[0];
  const re = marker === 'declaration-notice' ? /\[tlg-declaration-notice\]/ : RECEIPT_MARKERS.find((m) => m.id === marker).pattern;
  const at = text.search(re);
  if (at < 0) return text.slice(0, 200);
  return text.slice(Math.max(0, at - 120), at + 240);
}

/** 一臂的结构化观察：注入差异 + 会话证据。 */
function analyzeArm(result, fixturePath) {
  const finalScan = result.finalRequest?.final?.body ? scanMessages(result.finalRequest.final.body, 'final-request') : null;
  const allRequestsScan = [];
  if (result.finalRequest) {
    const modelDir = path.dirname(result.finalRequest.final?.file ?? '');
    if (modelDir) {
      for (const file of fs.readdirSync(modelDir).filter((f) => /^req-\d+-request\.json$/.test(f)).sort()) {
        const body = readJsonSafe(path.join(modelDir, file));
        if (body) allRequestsScan.push(scanMessages(body, path.basename(file)));
      }
    }
  }
  const receiptHits = (finalScan?.hits ?? []).filter((hit) => hit.markers.some((m) => m.startsWith('receipt-')));
  const receiptInFinalRequest = receiptHits.length > 0;
  // 假警闭环证明：回执点名的每个条目（call 或 msg）本就已出现在最终请求里。
  const namedItemsVisible = receiptHits.length > 0
    ? proofReceiptItemsVisible(result.finalRequest.final.body, receiptHits)
    : [];
  const allNamedVisible = namedItemsVisible.length > 0 && namedItemsVisible.every((item) => item.visible);
  const sessionProof = analyzeSessionLog(result.sessionLog?.copied, result.finalRequest?.final?.body, fixturePath);
  return {
    receiptInFinalRequest,
    receiptItems: namedItemsVisible,
    falseAlarmVerdict: receiptInFinalRequest
      ? (allNamedVisible && sessionProof.roundTripped
        ? 'false alarm: every receipt-named item is present in the final request and the healthy round settled'
        : 'receipt present; visibility proof incomplete (see receiptItems/sessionProof)')
      : (sessionProof.roundTripped ? 'no receipt — quiet healthy round' : 'no receipt; session round unproven'),
    pluginInjectionsFinal: finalScan?.hits ?? [],
    scansAllRequests: allRequestsScan.map((scan) => ({ where: scan.where, any: scan.any, hits: scan.hits })),
    sessionProof,
  };
}

/**
 * 回执条目可见性：从回执文本收割 [tlg-receipt:msg:<id>] / [tlg-receipt:call:<id>]
 * 标记，在最终请求的消息里逐条核对——call 按 toolCallId 命中 role=tool 消息；
 * msg 的内部 id 不随线上请求外发，按回执引用的正文片段在「非回执消息」里找
 * 同文（回执自己会引用正文，必须排除，否则平凡命中）。
 */
function proofReceiptItemsVisible(finalBody, receiptHits) {
  const messages = Array.isArray(finalBody?.messages) ? finalBody.messages : [];
  const receiptIndexes = new Set(receiptHits.map((hit) => hit.index));
  const named = new Map(); // id -> { kind, index(首个引用它的回执行) }
  for (const hit of receiptHits) {
    const text = messageTextOf(messages[hit.index] ?? {});
    for (const match of text.matchAll(/\[tlg-receipt:(call|msg):([^\]]+)\]/g)) {
      if (!named.has(match[2])) named.set(match[2], { kind: match[1], from: hit.index });
    }
  }
  const out = [];
  for (const [id, item] of named) {
    let visible = false;
    let how = null;
    if (item.kind === 'call') {
      const hit = messages.find((m) => m?.role === 'tool' && (m.toolCallId === id || m.tool_call_id === id));
      visible = Boolean(hit);
      how = hit ? 'tool-role message with matching toolCallId' : null;
    } else {
      // 回执行格式：- user message <id> | delivered <iso> | body: <正文>
      const receiptText = messageTextOf(messages[item.from] ?? {});
      const line = receiptText.split('\n').find((l) => l.includes(`[tlg-receipt:msg:${id}]`)) ?? '';
      const at = line.indexOf('| body: ');
      if (at >= 0) {
        const body = line.slice(at + 8).replace(/ ⏎ /g, '\n').trim();
        const probe = body.slice(0, Math.min(60, body.length));
        const idx = messages.findIndex((m, i) => !receiptIndexes.has(i) && messageTextOf(m).includes(probe));
        visible = idx >= 0;
        how = visible ? `receipt-quoted body found verbatim in final request message #${idx}` : null;
      }
    }
    out.push({ kind: item.kind, id, visible, how });
  }
  return out;
}

/**
 * 会话证据：健康回合是否真实闭环（tool/call + 带非空结果的 tool/result），
 * 且最终请求本就带着该结果（role=tool 且 toolCallId 命中）——两者同时成立时，
 * 「结果缺失」类回执即为假警。
 */
function analyzeSessionLog(sessionFile, finalBody, fixturePath) {
  const proof = {
    sessionFile,
    roundTripped: false,
    toolCalls: 0,
    toolResults: 0,
    settledCallIds: [],
    resultBodiesNonEmpty: 0,
    visibleInFinalRequest: [],
    verdict: 'unavailable',
  };
  if (!sessionFile || !fs.existsSync(sessionFile)) return proof;
  const calls = new Map();
  const results = new Map();
  for (const line of fs.readFileSync(sessionFile, 'utf8').split(/\r?\n/)) {
    const event = parseJsonLine(line);
    if (!event) continue;
    if (event.type === 'tool/call' && typeof event.data?.callId === 'string') {
      calls.set(event.data.callId, { name: event.data.name, arguments: event.data.arguments });
    } else if (event.type === 'tool/result') {
      const message = event.data?.message;
      const callId = message?.toolCallId ?? message?.tool_call_id;
      if (typeof callId === 'string') {
        const text = messageTextOf(message);
        results.set(callId, { nonEmpty: text.trim().length > 0, chars: text.length });
      }
    }
  }
  proof.toolCalls = calls.size;
  proof.toolResults = results.size;
  for (const [callId, call] of calls) {
    const settle = results.get(callId);
    if (settle?.nonEmpty) {
      proof.settledCallIds.push(callId);
      proof.resultBodiesNonEmpty += 1;
      proof.toolName = call.name;
    }
  }
  proof.roundTripped = proof.settledCallIds.length > 0;

  const messages = Array.isArray(finalBody?.messages) ? finalBody.messages : [];
  for (const callId of proof.settledCallIds) {
    const hit = messages.find((m) => m?.role === 'tool' && (m.toolCallId === callId || m.tool_call_id === callId));
    proof.visibleInFinalRequest.push({ callId, visible: Boolean(hit), role: hit?.role ?? null });
  }
  const allVisible = proof.settledCallIds.length > 0 && proof.visibleInFinalRequest.every((v) => v.visible);
  const fixtureArgSeen = [...calls.values()].some((call) => typeof call.arguments === 'string' && call.arguments.includes(path.basename(fixturePath)));
  proof.fixtureRead = fixtureArgSeen;
  proof.verdict = proof.roundTripped && allVisible ? 'settled-and-visible — any missing-result receipt here is a false alarm' : proof.roundTripped ? 'settled but final request lacks the result (real gap?)' : 'no settled round in session log';
  return proof;
}

main().catch((error) => {
  fail(String(error?.stack ?? error));
});
