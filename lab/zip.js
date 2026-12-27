'use strict';
/** Minimal zip reader (stored + deflate) so a whole folder of strategies can be dropped as one .zip. */
const zlib = require('zlib');
const MAX_ENTRIES = 300, MAX_TOTAL = 50 * 1024 * 1024, MAX_ENTRY = 5 * 1024 * 1024;

function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Not a valid .zip file');
  const count = buf.readUInt16LE(eocd + 10);
  if (count > MAX_ENTRIES) throw new Error(`Zip has ${count} files; the limit is ${MAX_ENTRIES}`);
  let off = buf.readUInt32LE(eocd + 16), total = 0; const out = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('Corrupt zip directory');
    const method = buf.readUInt16LE(off + 10), csize = buf.readUInt32LE(off + 20), usize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28), extraLen = buf.readUInt16LE(off + 30), cmtLen = buf.readUInt16LE(off + 32), lho = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    off += 46 + nameLen + extraLen + cmtLen;
    if (name.endsWith('/')) continue;
    if (usize > MAX_ENTRY) throw new Error(`${name} is larger than ${MAX_ENTRY / 1048576}MB`);
    total += usize; if (total > MAX_TOTAL) throw new Error('Zip expands to more than 50MB');
    const dataStart = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
    const raw = buf.subarray(dataStart, dataStart + csize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = zlib.inflateRawSync(raw, { maxOutputLength: MAX_ENTRY });
    else throw new Error(`${name}: unsupported compression method ${method}`);
    out.push({ name: name.split('/').pop(), path: name, data });
  }
  return out;
}
module.exports = { readZip };
