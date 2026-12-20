// runtime.mjs — 运行时支撑：通用小工具（log/fail/readJsonSafe）、统一 windowsHide 的子进程运行器（runCapture/runStreaming）与插件打包。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { PLUGIN_DIR } from './constants.mjs';
// ---------------------------------------------------------------- 工具函数

function log(message) {
  process.stderr.write(`[testbed] ${message}\n`);
}

function fail(message, code = 1) {
  process.stderr.write(`[testbed] FAIL: ${message}\n`);
  process.exit(code);
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** npm pack 插件目录；返回 tgz 绝对路径与 package.json 元数据。 */
async function packPlugin(runRoot) {
  const pkg = readJsonSafe(path.join(PLUGIN_DIR, 'package.json'));
  if (!pkg) fail(`plugin package.json unreadable at ${PLUGIN_DIR}`);
  const dest = path.join(runRoot, 'pkg');
  fs.mkdirSync(dest, { recursive: true });
  const npmCliCandidates = [
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  const npmCli = npmCliCandidates.find((p) => fs.existsSync(p));
  let code, stdout, stderr;
  if (npmCli) {
    ({ code, stdout, stderr } = await runCapture(process.execPath, [npmCli, 'pack', PLUGIN_DIR, '--pack-destination', dest], { timeoutMs: 120000, label: 'npm pack plugin' }));
  } else if (process.platform === 'win32') {
    ({ code, stdout, stderr } = await runCapture('npm.cmd', ['pack', PLUGIN_DIR, '--pack-destination', dest], { timeoutMs: 120000, label: 'npm pack plugin', shell: true }));
  } else {
    ({ code, stdout, stderr } = await runCapture('npm', ['pack', PLUGIN_DIR, '--pack-destination', dest], { timeoutMs: 120000, label: 'npm pack plugin', shell: false }));
  }
  if (code !== 0) fail(`npm pack failed: ${stderr.trim() || stdout.trim()}`);
  const name = stdout.trim().split(/\r?\n/).filter(Boolean).pop();
  const tgz = path.join(dest, name);
  if (!fs.existsSync(tgz)) fail(`npm pack reported ${name} but the file is missing`);
  return { tgz, meta: { name: pkg.name, version: pkg.version, packedAs: name } };
}

/** 结束子进程树：Windows 用 taskkill /T /F；POSIX 按进程组发送信号。 */
function killProcessTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return null;
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {
        try {
          child.kill();
        } catch {
          /* already gone */
        }
      });
      killer.unref?.();
    } catch {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    }
    return null;
  }
  if (child.pid) {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        /* already gone */
      }
    }
    const forceTimer = setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }
    }, 2000);
    forceTimer.unref?.();
    return forceTimer;
  }
  try {
    child.kill('SIGKILL');
  } catch {
    /* already gone */
  }
  return null;
}

/** 每个子进程统一 windowsHide:true（桌面纪律）。 */
function runCapture(exe, args, { timeoutMs: timeout = 60000, label = exe, cwd, env, shell = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn(exe, args, {
      cwd,
      env,
      shell,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutDec = new StringDecoder('utf8');
    const stderrDec = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';
    let settled = false;
    let forceKillTimer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      forceKillTimer = killProcessTree(child);
      stderr += `\n[testbed] ${label} timed out after ${timeout}ms (killed)`;
    }, timeout);
    child.stdout.on('data', (d) => {
      stdout += stdoutDec.write(d);
    });
    child.stderr.on('data', (d) => {
      stderr += stderrDec.write(d);
    });
    child.on('error', (error) => {
      stdout += stdoutDec.end();
      stderr += stderrDec.end();
      finish({ code: -1, stdout, stderr: `${stderr}\n${error.message}` });
    });
    child.on('close', (code) => {
      stdout += stdoutDec.end();
      stderr += stderrDec.end();
      finish({ code, stdout, stderr });
    });
  });
}

/** 流式跑一条命令，stdout 逐行回调（供 NDJSON 事件流落盘）。 */
function runStreaming(exe, args, { timeoutMs: timeout = 180000, label = exe, cwd, env, onStdoutLine, onStderrChunk } = {}) {
  return new Promise((resolve) => {
    const child = spawn(exe, args, {
      cwd,
      env,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutDec = new StringDecoder('utf8');
    const stderrDec = new StringDecoder('utf8');
    let stdoutBuf = '';
    let stderrAll = '';
    let timedOut = false;
    let settled = false;
    let forceKillTimer = null;
    const drainLines = () => {
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (onStdoutLine) onStdoutLine(line);
      }
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      forceKillTimer = killProcessTree(child);
    }, timeout);
    child.stdout.on('data', (d) => {
      stdoutBuf += stdoutDec.write(d);
      drainLines();
    });
    child.stderr.on('data', (d) => {
      stderrAll += stderrDec.write(d);
      if (onStderrChunk) onStderrChunk(d);
    });
    child.on('error', (error) => {
      stdoutBuf += stdoutDec.end();
      drainLines();
      if (stdoutBuf.length > 0 && onStdoutLine) onStdoutLine(stdoutBuf);
      stdoutBuf = '';
      stderrAll += stderrDec.end();
      finish({ code: -1, stderr: `${stderrAll}\n${error.message}`, timedOut });
    });
    child.on('close', (code) => {
      stdoutBuf += stdoutDec.end();
      drainLines();
      if (stdoutBuf.length > 0 && onStdoutLine) onStdoutLine(stdoutBuf);
      stdoutBuf = '';
      stderrAll += stderrDec.end();
      finish({ code, stderr: stderrAll, timedOut });
    });
  });
}

export { log, fail, readJsonSafe, runCapture, runStreaming, packPlugin };
