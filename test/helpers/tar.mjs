// A tiny ustar writer for tests. It writes whatever it is told, hostile headers included.
import zlib from 'node:zlib';

const pad = (n) => Buffer.alloc((512 - (n % 512)) % 512);

/**
 * One header block plus data. Fields: name, data (Buffer|string), type ('0' file, '5' dir,
 * '2' symlink, '1' hardlink, 'x' PAX, ...), mode, linkname, prefix, and raw overrides:
 * sizeField (the 12-byte size text), checksum (a wrong number), magic.
 */
export function entry({ name, data = '', type = '0', mode = 0o644, linkname = '', prefix = '', sizeField = null, checksum = null, magic = 'ustar' }) {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write(mode.toString(8).padStart(7, '0'), 100);
  h.write('0000000', 108);
  h.write('0000000', 116);
  h.write(sizeField ?? body.length.toString(8).padStart(11, '0'), 124, 12, 'latin1');
  h.write('00000000000', 136);
  h.write(type, 156);
  h.write(linkname, 157, 100, 'utf8');
  h.write(magic, 257);
  if (magic === 'ustar') h.write('00', 263);
  h.write(prefix, 345, 155, 'utf8');
  h.fill(0x20, 148, 156);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${(checksum ?? sum).toString(8).padStart(6, '0')}\0 `, 148, 8, 'latin1');
  return Buffer.concat([h, body, pad(body.length)]);
}

/** A PAX extended header (type x) carrying `records` ({ key: value }). */
export function pax(records, name = 'PaxHeader') {
  const lines = Object.entries(records).map(([k, v]) => {
    const kv = ` ${k}=${v}\n`;
    let len = Buffer.byteLength(kv) + 1;
    while (`${len}`.length + Buffer.byteLength(kv) !== len) len = `${len}`.length + Buffer.byteLength(kv);
    return `${len}${kv}`;
  });
  return entry({ name, type: 'x', data: lines.join('') });
}

export const END = Buffer.alloc(1024);
export const tar = (...blocks) => Buffer.concat([...blocks, END]);
export const gzip = (buf) => zlib.gzipSync(buf, { level: 9 });
