// capture.mjs — JSONL 解析与捕获：会话日志定位与 zstd 帧解码、目录遍历、可选观测日志拷贝。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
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
    const rel = path.relative(dshHome, file);
    if (sessionId && !rel.includes(sessionId)) return;
    hits.push(file);
  });
  if (hits.length === 0) return null;
  const candidates = hits.length;
  const src = hits.sort().pop();
  const dest = path.join(outDir, `session-${sessionId ?? path.basename(src).replace(/\.zstd$/, '')}.jsonl`);
  fs.writeFileSync(dest, decodeSessionLog(src));
  // present 语义对齐 captureOptional：走到这里说明会话文件已捕获并解码落盘。
  return { present: true, source: src, copied: dest, compressed: src.endsWith('.zstd'), candidates };
}

const ZSTD_MAGIC = 0xFD2FB528;
const ZSTD_SKIPPABLE_MASK = 0xFFFFFFF0;
const ZSTD_SKIPPABLE_MAGIC = 0x184D2A50;

/**
 * 按 RFC 8878 帧头与块头逐帧定位边界，避免压缩载荷中偶现魔数导致的误切；
 * 同时跳过 skippable frames（0x184D2A50..0x184D2A5F）。
 */
function findZstdFrameEnd(bytes, start, file) {
  if (start + 4 > bytes.length) {
    throw new Error(`Truncated zstd frame magic at offset ${start} in ${file}`);
  }
  const magic = bytes.readUInt32LE(start);
  if ((magic & ZSTD_SKIPPABLE_MASK) === ZSTD_SKIPPABLE_MAGIC) {
    if (start + 8 > bytes.length) {
      throw new Error(`Truncated zstd skippable frame header at offset ${start} in ${file}`);
    }
    const frameSize = bytes.readUInt32LE(start + 4);
    const end = start + 8 + frameSize;
    if (end > bytes.length) {
      throw new Error(`Truncated zstd skippable frame payload at offset ${start} (need ${end}, have ${bytes.length}) in ${file}`);
    }
    return { end, skippable: true };
  }
  if (magic !== ZSTD_MAGIC) {
    throw new Error(`Invalid zstd frame magic 0x${magic.toString(16)} at offset ${start} in ${file}`);
  }
  if (start + 5 > bytes.length) {
    throw new Error(`Truncated zstd frame header descriptor at offset ${start} in ${file}`);
  }
  const fhd = bytes[start + 4];
  const contentSizeFlag = (fhd >> 6) & 3;
  const singleSegment = (fhd >> 5) & 1;
  const checksumFlag = (fhd >> 2) & 1;
  const dictIdFlag = fhd & 3;
  const windowDescBytes = singleSegment ? 0 : 1;
  const dictIdBytes = [0, 1, 2, 4][dictIdFlag];
  const fcsBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : (1 << contentSizeFlag);
  let pos = start + 5 + windowDescBytes + dictIdBytes + fcsBytes;
  if (pos > bytes.length) {
    throw new Error(`Truncated zstd frame header at offset ${start} in ${file}`);
  }
  while (true) {
    if (pos + 3 > bytes.length) {
      throw new Error(`Truncated zstd block header at offset ${pos} in ${file}`);
    }
    const blockHeader = bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16);
    const lastBlock = blockHeader & 1;
    const blockType = (blockHeader >> 1) & 3;
    const blockSize = blockHeader >> 3;
    if (blockType === 3) {
      throw new Error(`Reserved zstd block type at offset ${pos} in ${file}`);
    }
    const payloadSize = blockType === 1 ? 1 : blockSize;
    pos += 3 + payloadSize;
    if (pos > bytes.length) {
      throw new Error(`Truncated zstd block payload at offset ${pos} (have ${bytes.length}) in ${file}`);
    }
    if (lastBlock === 1) {
      const end = pos + (checksumFlag ? 4 : 0);
      if (end > bytes.length) {
        throw new Error(`Truncated zstd frame checksum at offset ${pos} in ${file}`);
      }
      return { end, skippable: false };
    }
  }
}

/**
 * 会话存储是「独立 zstd 帧的拼接：一帧 header 行 + 每个 append 批次一帧」
 * （Node 内置 Zstandard API 默认级别写出）。按 RFC 8878 解析帧边界逐帧
 * zstdDecompressSync 后按字节拼接，得到原始 JSONL 明文。
 */
function decodeSessionLog(file) {
  const bytes = fs.readFileSync(file);
  if (!file.endsWith('.zstd')) return bytes.toString('utf8');
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw new Error(`Node ${process.version} does not provide zlib.zstdDecompressSync (requires Node >= 22.15 with Zstandard support); cannot decode ${file}`);
  }
  if (bytes.length === 0) return '';
  const parts = [];
  let offset = 0;
  while (offset < bytes.length) {
    const { end, skippable } = findZstdFrameEnd(bytes, offset, file);
    if (!skippable) {
      parts.push(zlib.zstdDecompressSync(bytes.subarray(offset, end)));
    }
    offset = end;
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

export { parseJsonLine, captureSessionLog, decodeSessionLog, captureOptional };
