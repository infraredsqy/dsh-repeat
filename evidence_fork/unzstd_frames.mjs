// Split multi-frame zstd file (frames appended sequentially) and decompress each frame.
// Frame magic: 28 B5 2F FD (little-endian 0xFD2FB528).
import { zstdDecompressSync } from 'node:zlib';
import fs from 'node:fs';

const [,, inFile, outFile] = process.argv;
const buf = fs.readFileSync(inFile);
const magic = Buffer.from([0x28, 0xB5, 0x2F, 0xFD]);

// find all magic offsets
const offsets = [];
let idx = 0;
while (true) {
  const i = buf.indexOf(magic, idx);
  if (i === -1) break;
  offsets.push(i);
  idx = i + 1;
}
if (offsets.length === 0 || offsets[0] !== 0) offsets.unshift(0);

const chunks = [];
let ok = 0, fail = 0;
for (let k = 0; k < offsets.length; k++) {
  const start = offsets[k];
  const end = k + 1 < offsets.length ? offsets[k + 1] : buf.length;
  // try slice up to next magic; if a false-positive magic split it, extend until success
  let sEnd = end, done = false;
  while (sEnd <= buf.length) {
    try {
      chunks.push(zstdDecompressSync(buf.subarray(start, sEnd)));
      ok++; done = true; break;
    } catch (e) {
      const nextMagic = offsets.find(o => o > sEnd);
      if (nextMagic === undefined) { sEnd = buf.length; }
      else sEnd = nextMagic;
      if (sEnd >= buf.length && sEnd <= end) sEnd = buf.length;
      // avoid infinite loop when no more magics and already at end
      if (sEnd > buf.length) break;
    }
  }
  if (!done) fail++;
}
const out = Buffer.concat(chunks);
fs.writeFileSync(outFile, out);
console.log(`${inFile}: frames=${offsets.length} ok=${ok} fail=${fail} -> ${outFile} (${out.length} bytes)`);
