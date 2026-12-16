// Hostile archives shared by tar.test.mjs and sync-core.test.mjs.
import { END, entry, pax, tar } from './tar.mjs';

/** Hostile archives the reader itself must refuse: [name, buffer, message pattern, readTar options]. */
export const READ_CASES = [
  ['no end marker', Buffer.concat([entry({ name: 'a', data: 'x' })]), /end-of-archive/],
  ['half an end marker', Buffer.concat([entry({ name: 'a', data: 'x' }), Buffer.alloc(512)]), /end-of-archive/],
  ['size not octal', tar(entry({ name: 'a', data: 'x', sizeField: '00000000009' })), /size field is not an octal/],
  ['size with a sign', tar(entry({ name: 'a', data: 'x', sizeField: '-0000000001' })), /size field is not an octal/],
  ['bad checksum', tar(entry({ name: 'a', data: 'x', checksum: 1234 })), /bad header checksum/],
  ['truncated entry', Buffer.concat([entry({ name: 'a', data: 'x', sizeField: '00000010000' }), END]), /truncated entry/],
  ['entry over the limit', tar(entry({ name: 'a', data: 'x'.repeat(600) })), /over the 512-byte limit/, { maxEntryBytes: 512 }],
  ['archive over the limit', tar(entry({ name: 'a', data: 'x'.repeat(400) }), entry({ name: 'b', data: 'x'.repeat(400) })), /archive is over/, { maxTotalBytes: 700 }],
  ['PAX size record', tar(pax({ size: '1' }), entry({ name: 'a', data: 'x' })), /PAX size record/],
  ['two PAX headers', tar(pax({ path: 'a' }), pax({ path: 'b' }), entry({ name: 'c' })), /two PAX headers/],
  ['PAX header without an entry', tar(pax({ path: 'a' })), /PAX header without an entry/],
  ['malformed PAX record', tar(entry({ name: 'p', type: 'x', data: '99 path=a\n' }), entry({ name: 'a' })), /bad PAX record/],
];

/** Archives the reader accepts but the extractor must refuse: [name, buffer, message pattern]. */
export const WRITE_CASES = [
  ['parent traversal', tar(entry({ name: '../evil', data: 'x' })), /unsafe path/],
  ['traversal inside a path', tar(entry({ name: 'a/../../evil', data: 'x' })), /unsafe path/],
  ['POSIX absolute path', tar(entry({ name: '/etc/evil', data: 'x' })), /unsafe path/],
  ['Windows drive path', tar(entry({ name: 'C:/evil', data: 'x' })), /unsafe path/],
  ['Windows backslash path', tar(entry({ name: '..\\evil', data: 'x' })), /unsafe path/],
  ['UNC path', tar(entry({ name: '\\\\server\\share\\evil', data: 'x' })), /unsafe path/],
  ['NTFS stream', tar(entry({ name: 'a.js:hidden', data: 'x' })), /unsafe path/],
  ['PAX path traversal', tar(pax({ path: '../evil' }), entry({ name: 'innocent', data: 'x' })), /unsafe path/],
  ['ustar prefix traversal', tar(entry({ name: 'evil', prefix: '..', data: 'x' })), /unsafe path/],
  ['symlink entry', tar(entry({ name: 'link', type: '2', linkname: '/etc/passwd' })), /symlink entries are not supported/],
  ['hard link entry', tar(entry({ name: 'link', type: '1', linkname: 'a' })), /1 entries are not supported/],
  ['duplicate file', tar(entry({ name: 'a', data: 'x' }), entry({ name: 'a', data: 'y' })), /duplicate archive entry/],
  ['file under a file', tar(entry({ name: 'a', data: 'x' }), entry({ name: 'a/b', data: 'y' })), /duplicate archive entry/],
  ['case clash', tar(entry({ name: 'Dir/a', data: 'x' }), entry({ name: 'dir/b', data: 'y' })), /differ only in case/],
  ['Unicode clash (NFC vs NFD)', tar(entry({ name: 'caf\u00e9', data: 'x' }), entry({ name: 'cafe\u0301', data: 'y' })), /differ only in case/],
  ['receipt in the archive', tar(entry({ name: '.dodd-release-receipt.json', data: '{}' })), /only the installer writes/],
];
