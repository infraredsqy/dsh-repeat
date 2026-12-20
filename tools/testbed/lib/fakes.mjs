// fakes.mjs — 假模型与假网关生命周期：windowsHide 起停、listen 行缓冲握手、定时器清理与日志关闭。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { parseJsonLine } from './capture.mjs';
import { TESTBED_DIR } from './constants.mjs';

function waitForListen(child, { name, logPath, logStream, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
    const buffers = { stdout: '', stderr: '' };

    const checkLine = (line) => {
      const event = parseJsonLine(line);
      if (event?.event === 'listen') {
        finish(resolve, event);
        return true;
      }
      return false;
    };

    const feed = (streamKey, chunk) => {
      if (settled) return;
      buffers[streamKey] += decoders[streamKey].write(chunk);
      let idx;
      while ((idx = buffers[streamKey].indexOf('\n')) >= 0) {
        const line = buffers[streamKey].slice(0, idx);
        buffers[streamKey] = buffers[streamKey].slice(idx + 1);
        if (checkLine(line)) return;
      }
    };

    const flush = (streamKey) => {
      if (settled) return;
      buffers[streamKey] += decoders[streamKey].end();
      if (buffers[streamKey].length > 0) {
        const tail = buffers[streamKey];
        buffers[streamKey] = '';
        checkLine(tail);
      }
    };

    const onStdout = (d) => feed('stdout', d);
    const onStderr = (d) => feed('stderr', d);
    const onExit = (code) => {
      flush('stdout');
      flush('stderr');
      if (!settled) finish(reject, new Error(`${name} exited early (code=${code}); log: ${logPath}`));
    };
    const onError = (error) => {
      finish(reject, error);
    };

    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onStdout);
      child.stderr.off('data', onStderr);
      child.off('close', onExit);
      child.off('error', onError);
    };

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      finish(reject, new Error(`${name} did not report listen within ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on('data', onStdout);
    child.stderr.on('data', onStderr);
    child.on('close', onExit);
    child.on('error', onError);
  }).catch(async (error) => {
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    } catch {
      /* already gone */
    }
    if (logStream && !logStream.destroyed) {
      await new Promise((resolve) => logStream.end(() => resolve()));
    }
    throw error;
  });
}

async function stopChild(entry) {
  if (!entry) return;
  const { child, logStream } = entry;
  if (child && child.exitCode === null && child.signalCode === null) {
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(killTimer);
        child.off('close', finish);
        resolve();
      };
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
        finish();
      }, 3000);
      killTimer.unref?.();
      child.once('close', finish);
      try {
        child.kill();
      } catch {
        finish();
      }
    });
  }
  if (logStream && !logStream.destroyed) {
    await new Promise((resolve) => {
      logStream.end(() => resolve());
    });
  }
}

// ---------------------------------------------------------------- 假模型管理

async function startFakeModel({ outDir, fixturePath, timeoutMs, extraArgs }) {
  fs.mkdirSync(outDir, { recursive: true });
  const logPath = path.join(outDir, 'fake-model.log');
  const logStream = fs.createWriteStream(logPath, { flags: 'a' });
  const child = spawn(process.execPath, [path.join(TESTBED_DIR, 'fake-model.mjs'), '--port', '0', '--out', outDir, '--fixture', fixturePath, ...(extraArgs ?? [])], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(logStream, { end: false });
  child.stderr.pipe(logStream, { end: false });
  const info = await waitForListen(child, { name: 'fake-model', logPath, logStream, timeoutMs });
  return { child, pid: child.pid, port: info.port, url: info.url, logPath, logStream };
}

async function stopFakeModel(model) {
  await stopChild(model);
}

/** 假网关启动：listen 握手与假模型同构（windowsHide、回环随机口）。 */
async function startFakeGateway({ outDir, upstreamUrl, fault, faultSeq, duplicateTimes, truncateChars, timeoutMs }) {
  fs.mkdirSync(outDir, { recursive: true });
  const logPath = path.join(outDir, 'fake-gateway.log');
  const logStream = fs.createWriteStream(logPath, { flags: 'a' });
  const args = Array.isArray(faultSeq) && faultSeq.length > 0
    ? [path.join(TESTBED_DIR, 'fake-gateway.mjs'), '--port', '0', '--out', outDir, '--upstream', upstreamUrl, '--fault-seq', faultSeq.join(',')]
    : [path.join(TESTBED_DIR, 'fake-gateway.mjs'), '--port', '0', '--out', outDir, '--upstream', upstreamUrl, '--fault', fault];
  if (Number.isFinite(truncateChars)) args.push('--truncate-chars', String(truncateChars));
  if (Number.isInteger(duplicateTimes) && duplicateTimes >= 2) args.push('--duplicate-times', String(duplicateTimes));
  const child = spawn(process.execPath, args, {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(logStream, { end: false });
  child.stderr.pipe(logStream, { end: false });
  const info = await waitForListen(child, { name: 'fake-gateway', logPath, logStream, timeoutMs });
  return { child, pid: child.pid, port: info.port, url: info.url, outDir, logPath, logStream };
}

async function stopFakeGateway(gateway) {
  await stopChild(gateway);
}

export { startFakeModel, stopFakeModel, startFakeGateway, stopFakeGateway };
