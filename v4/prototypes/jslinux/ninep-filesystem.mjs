const MAX_MESSAGE_BYTES = 8 * 1024 * 1024 + 4096;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const SERVER_MSIZE = 1024 * 1024;
const MIN_MSIZE = 256;
const MAX_FIDS_PER_CONNECTION = 1024;
const MAX_CONNECTIONS = 16;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const T = Object.freeze({
  VERSION: 100, AUTH: 102, ATTACH: 104, FLUSH: 108, WALK: 110,
  STATFS: 8, LOPEN: 12, LCREATE: 14, GETATTR: 24, SETATTR: 26,
  READDIR: 40, FSYNC: 50, MKDIR: 72, RENAMEAT: 74, UNLINKAT: 76,
  READ: 116, WRITE: 118, CLUNK: 120, REMOVE: 122
});
const R = Object.freeze({ LERROR: 7, VERSION: 101, ATTACH: 105, FLUSH: 109, WALK: 111, STATFS: 9 });

class P9Error extends Error {
  constructor(errno, message) { super(message); this.errno = errno; }
}
const errno = Object.freeze({
  EPERM: 1, ENOENT: 2, EIO: 5, EBADF: 9, EACCES: 13, EEXIST: 17,
  ENOTDIR: 20, EISDIR: 21, EINVAL: 22, EFBIG: 27, ENOSPC: 28,
  ENOTEMPTY: 39, EPROTO: 71, EOPNOTSUPP: 95
});
function p9fail(code, message) { throw new P9Error(code, message); }

class Reader {
  constructor(bytes) { this.bytes = bytes; this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); this.at = 0; }
  need(length) { if (!Number.isInteger(length) || length < 0 || this.at + length > this.bytes.length) p9fail(errno.EPROTO, 'truncated 9P request'); }
  u8() { this.need(1); return this.view.getUint8(this.at++); }
  u16() { this.need(2); const value = this.view.getUint16(this.at, true); this.at += 2; return value; }
  u32() { this.need(4); const value = this.view.getUint32(this.at, true); this.at += 4; return value; }
  u64() { this.need(8); const value = this.view.getBigUint64(this.at, true); this.at += 8; return value; }
  raw(length) { this.need(length); const value = this.bytes.slice(this.at, this.at + length); this.at += length; return value; }
  string() { const length = this.u16(); return decoder.decode(this.raw(length)); }
  done() { if (this.at !== this.bytes.length) p9fail(errno.EPROTO, 'unexpected extra bytes in 9P request'); }
}

class Writer {
  constructor() { this.parts = []; this.length = 0; }
  add(bytes) { const value = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes); this.parts.push(value); this.length += value.length; return this; }
  u8(value) { return this.add(Uint8Array.of(Number(value) & 0xff)); }
  u16(value) { const out = new Uint8Array(2); new DataView(out.buffer).setUint16(0, Number(value), true); return this.add(out); }
  u32(value) { const out = new Uint8Array(4); new DataView(out.buffer).setUint32(0, Number(value) >>> 0, true); return this.add(out); }
  u64(value) { const out = new Uint8Array(8); new DataView(out.buffer).setBigUint64(0, BigInt(value), true); return this.add(out); }
  string(value) { const bytes = encoder.encode(String(value)); if (bytes.length > 65535) p9fail(errno.EINVAL, '9P string too long'); return this.u16(bytes.length).add(bytes); }
  finish() { const out = new Uint8Array(this.length); let at = 0; for (const part of this.parts) { out.set(part, at); at += part.length; } return out; }
}

function concat(chunks, length) {
  const out = new Uint8Array(length); let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
  return out;
}
function message(type, tag, payload = new Uint8Array(0)) {
  const out = new Uint8Array(7 + payload.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length, true); view.setUint8(4, type); view.setUint16(5, tag, true);
  out.set(payload, 7); return out;
}
function errorNumber(error) {
  if (error instanceof P9Error) return error.errno;
  if (error?.status === 404) return errno.ENOENT;
  if (error?.status === 409) return errno.EEXIST;
  if (error?.status === 413) return errno.EFBIG;
  if (error?.status === 400) return errno.EINVAL;
  return errno.EIO;
}
function addQid(writer, tree, item) {
  writer.u8(item.type === 'folder' ? 0x80 : 0);
  writer.u32((Number(item.date) || 0) >>> 0);
  writer.u64(qidPath(item.id));
  return writer;
}
function qidPath(id) {
  let hash = 0xcbf29ce484222325n;
  for (const byte of encoder.encode(String(id))) { hash ^= BigInt(byte); hash = BigInt.asUintN(64, hash * 0x100000001b3n); }
  return hash || 1n;
}
function modeOf(item) { return (item.type === 'folder' ? 0x4000 : 0x8000) | (Number(item.mode ?? (item.type === 'folder' ? 0o755 : 0o644)) & 0o7777); }
function nameValid(name) { return typeof name === 'string' && name.length > 0 && encoder.encode(name).length <= 255 && name !== '.' && name !== '..' && !/[\/\\\u0000-\u001f\u007f]/u.test(name); }
function findChild(tree, parent, name) { return (parent.children || []).map((id) => tree[id]).find((item) => item?.name === name && !item.trash); }
function itemByFid(tree, fids, fid) {
  const id = fids.get(fid); const item = id && tree[id];
  if (!item) p9fail(errno.ENOENT, 'unknown 9P fid');
  return item;
}
function bindFid(fids, fid, id, replace = false) {
  if (!replace && fids.has(fid)) p9fail(errno.EEXIST, '9P fid already exists');
  if (!fids.has(fid) && fids.size >= MAX_FIDS_PER_CONNECTION) p9fail(errno.ENOSPC, '9P connection fid limit reached');
  fids.set(fid, id);
}
function storageUpdate(storage, drive, mutate) {
  if (typeof storage.update === 'function') return storage.update(drive, mutate);
  return Promise.resolve(storage.load(drive)).then((tree) => {
    const result = mutate(tree);
    return Promise.resolve(storage.save(drive, tree)).then(() => result);
  });
}
function decodeFile(content) {
  const text = String(content || '');
  const match = text.match(/^data:([^;,]*)(;base64)?,([\s\S]*)$/i);
  if (!match) return encoder.encode(text);
  if (match[2]) {
    const binary = atob(match[3]); const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  }
  return encoder.encode(decodeURIComponent(match[3]));
}
function encodeFile(bytes, mime = 'application/octet-stream') {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${mime};base64,${btoa(binary)}`;
}
function mimeForName(name) {
  const ext = name.toLowerCase().split('.').pop();
  if (['txt', 'md', 'log', 'sh', 'conf', 'ini'].includes(ext)) return 'text/plain';
  if (ext === 'json') return 'application/json';
  if (['html', 'htm'].includes(ext)) return 'text/html';
  if (ext === 'js' || ext === 'mjs') return 'text/javascript';
  if (ext === 'css') return 'text/css';
  return 'application/octet-stream';
}
function ensureParent(tree, node) {
  const parent = tree[node.parentId];
  if (!parent || parent.type !== 'folder') p9fail(errno.EIO, 'filesystem parent is missing');
  return parent;
}
function resolveIdPath(tree, start, names) {
  let node = start; const qids = [];
  for (const name of names) {
    if (name === '.' || name === '') { qids.push(node); continue; }
    if (name === '..') { node = tree[node.parentId] || tree.root; qids.push(node); continue; }
    if (node.type !== 'folder') break;
    node = findChild(tree, node, name);
    if (!node) break;
    qids.push(node);
  }
  return { node, qids };
}

function buildGetattr(tree, item) {
  const bytes = item.type === 'file' ? decodeFile(item.content) : new Uint8Array(0);
  const size = BigInt(bytes.length);
  const seconds = BigInt(Math.floor((Number(item.date) || Date.now()) / 1000));
  const writer = new Writer();
  writer.u64(0x3fffn); addQid(writer, tree, item);
  writer.u32(modeOf(item)); writer.u32(0); writer.u32(0);
  writer.u64(item.type === 'folder' ? BigInt((item.children || []).filter((id) => tree[id] && !tree[id].trash).length + 2) : 1n);
  writer.u64(0n).u64(size).u64(4096n).u64((size + 511n) / 512n);
  writer.u64(seconds).u64(0n).u64(seconds).u64(0n).u64(seconds).u64(0n);
  writer.u64(0n).u64(0n).u64(0n).u64(0n);
  return writer.finish();
}

export function createNinePFilesHandler(storage, drive = 'indexeddb') {
  if (!storage || typeof storage.load !== 'function' || typeof storage.save !== 'function') throw new TypeError('storage.load/save are required');
  if (drive !== 'local' && drive !== 'indexeddb') throw new TypeError('drive must be local or indexeddb');

  return async function handleNinePConnection(connection) {
    const fids = new Map();
    const opened = new Map();
    let msize = SERVER_MSIZE;
    let buffer = new Uint8Array(0);
    let writer;
    try {
      writer = connection.writable.getWriter();
      const reply = async (type, tag, payload) => writer.write(message(type, tag, payload));
      const failReply = async (tag, error) => reply(R.LERROR, tag, new Writer().u32(errorNumber(error)).finish());

      const dispatch = async (frame) => {
        const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
        const type = view.getUint8(4), tag = view.getUint16(5, true);
        const r = new Reader(frame.subarray(7));
        try {
          if (type === T.VERSION) {
            const requested = r.u32(); const version = r.string(); r.done();
            fids.clear(); opened.clear();
            msize = Math.min(requested, SERVER_MSIZE);
            if (version !== '9P2000.L' || requested < MIN_MSIZE) return reply(R.VERSION, tag, new Writer().u32(msize).string('unknown').finish());
            return reply(R.VERSION, tag, new Writer().u32(msize).string('9P2000.L').finish());
          }
          if (type === T.AUTH) p9fail(errno.EACCES, 'authentication is not required');

          if (type === T.ATTACH) {
            const fid = r.u32(); const afid = r.u32(); r.string(); const aname = r.string(); r.u32(); r.done();
            if (afid !== 0xffffffff) p9fail(errno.EACCES, '9P authentication fids are unsupported');
            if (aname && aname !== '/' && aname !== drive) p9fail(errno.ENOENT, 'unknown WebDesk Files export');
            const tree = await storage.load(drive);
            if (!tree.root) p9fail(errno.EIO, 'WebDesk Files tree is unavailable');
            bindFid(fids, fid, 'root');
            return reply(R.ATTACH, tag, addQid(new Writer(), tree, tree.root).finish());
          }

          if (type === T.FLUSH) { r.u16(); r.done(); return reply(R.FLUSH, tag, new Uint8Array(0)); }
          if (type === T.WALK) {
            const fid = r.u32(), newfid = r.u32(), count = r.u16();
            if (count > 64) p9fail(errno.EINVAL, 'too many path components in 9P walk');
            const names = Array.from({ length: count }, () => r.string()); r.done();
            const startId = fids.get(fid);
            if (!startId) p9fail(errno.EBADF, 'unknown source fid');
            if (newfid !== fid && fids.has(newfid)) p9fail(errno.EEXIST, 'destination fid already exists');
            const tree = await storage.load(drive);
            const start = tree[startId];
            if (!start) p9fail(errno.ENOENT, 'source fid no longer exists');
            const { node, qids } = resolveIdPath(tree, start, names);
            if (count && qids.length === 0) p9fail(errno.ENOENT, 'path component not found');
            if (qids.length === count) bindFid(fids, newfid, node.id, newfid === fid);
            else if (qids.length && newfid !== fid) bindFid(fids, newfid, qids.at(-1).id);
            const out = new Writer().u16(qids.length);
            for (const qidNode of qids) addQid(out, tree, qidNode);
            return reply(R.WALK, tag, out.finish());
          }

          if (type === T.STATFS) {
            const fid = r.u32(); r.done();
            const tree = await storage.load(drive); itemByFid(tree, fids, fid);
            const out = new Writer().u32(0x01021997).u32(4096).u64(131072n).u64(100000n).u64(100000n).u64(100000n).u64(100000n).u64(1n).u32(255);
            return reply(R.STATFS, tag, out.finish());
          }

          if (type === T.LOPEN) {
            const fid = r.u32(), flags = r.u32(); r.done();
            let tree = await storage.load(drive); let item = itemByFid(tree, fids, fid);
            if (item.type === 'file' && (flags & 0x200)) {
              await storageUpdate(storage, drive, (current) => {
                const file = itemByFid(current, fids, fid);
                file.content = encodeFile(new Uint8Array(0), mimeForName(file.name)); file.size = 0; file.date = Date.now();
              });
              tree = await storage.load(drive); item = itemByFid(tree, fids, fid);
            }
            opened.set(fid, flags);
            return reply(T.LOPEN + 1, tag, addQid(new Writer(), tree, item).u32(Math.max(0, msize - 24)).finish());
          }

          if (type === T.LCREATE) {
            const fid = r.u32(), name = r.string(), flags = r.u32(), mode = r.u32(); r.u32(); r.done();
            if (!nameValid(name)) p9fail(errno.EINVAL, 'invalid file name');
            const result = await storageUpdate(storage, drive, (tree) => {
              const parent = itemByFid(tree, fids, fid);
              if (parent.type !== 'folder') p9fail(errno.ENOTDIR, 'create target is not a folder');
              if (findChild(tree, parent, name)) p9fail(errno.EEXIST, 'file already exists');
              const id = 'f_' + Math.random().toString(36).slice(2, 13) + Date.now().toString(36);
              const item = { id, name, type: 'file', content: encodeFile(new Uint8Array(0), mimeForName(name)), size: 0, mode: mode & 0o7777, parentId: parent.id, starred: false, trash: false, date: Date.now() };
              parent.children ||= []; parent.children.push(id); tree[id] = item; return item;
            });
            bindFid(fids, fid, result.id, true); opened.set(fid, flags);
            const tree = await storage.load(drive);
            return reply(T.LCREATE + 1, tag, addQid(new Writer(), tree, tree[result.id]).u32(Math.max(0, msize - 24)).finish());
          }

          if (type === T.MKDIR) {
            const dirfid = r.u32(), name = r.string(), mode = r.u32(); r.u32(); r.done();
            if (!nameValid(name)) p9fail(errno.EINVAL, 'invalid directory name');
            const result = await storageUpdate(storage, drive, (tree) => {
              const parent = itemByFid(tree, fids, dirfid);
              if (parent.type !== 'folder') p9fail(errno.ENOTDIR, 'mkdir target is not a folder');
              if (findChild(tree, parent, name)) p9fail(errno.EEXIST, 'directory already exists');
              const id = 'd_' + Math.random().toString(36).slice(2, 13) + Date.now().toString(36);
              const item = { id, name, type: 'folder', children: [], mode: mode & 0o7777, parentId: parent.id, starred: false, trash: false, date: Date.now() };
              parent.children ||= []; parent.children.push(id); tree[id] = item; return item;
            });
            const tree = await storage.load(drive);
            return reply(T.MKDIR + 1, tag, addQid(new Writer(), tree, tree[result.id]).finish());
          }

          if (type === T.GETATTR) {
            const fid = r.u32(); r.u64(); r.done();
            const tree = await storage.load(drive), item = itemByFid(tree, fids, fid);
            return reply(T.GETATTR + 1, tag, buildGetattr(tree, item));
          }

          if (type === T.SETATTR) {
            const fid = r.u32(), valid = r.u32(), mode = r.u32(); r.u32(); r.u32();
            const size = r.u64(); r.u64(); r.u64(); r.u64(); r.u64(); r.done();
            if ((valid & ~0x9) !== 0) p9fail(errno.EOPNOTSUPP, 'only mode and file size changes are supported');
            await storageUpdate(storage, drive, (tree) => {
              const item = itemByFid(tree, fids, fid);
              if (valid & 0x1) item.mode = mode & 0o7777;
              if (valid & 0x8) {
                if (item.type !== 'file') p9fail(errno.EISDIR, 'cannot set directory size');
                if (size > BigInt(MAX_FILE_BYTES)) p9fail(errno.EFBIG, 'file exceeds the 8 MiB prototype limit');
                const current = decodeFile(item.content);
                const target = Number(size); const next = new Uint8Array(target); next.set(current.subarray(0, target));
                item.content = encodeFile(next, mimeForName(item.name)); item.size = target;
                item.date = Date.now();
              }
            });
            return reply(T.SETATTR + 1, tag, new Uint8Array(0));
          }

          if (type === T.READ) {
            const fid = r.u32(), offset = r.u64(), count = r.u32(); r.done();
            const tree = await storage.load(drive), item = itemByFid(tree, fids, fid);
            if (item.type === 'folder') p9fail(errno.EISDIR, 'use readdir for folders');
            const data = decodeFile(item.content);
            const start = offset > BigInt(Number.MAX_SAFE_INTEGER) ? data.length : Number(offset);
            const chunk = start >= data.length ? new Uint8Array(0) : data.slice(start, Math.min(data.length, start + Math.min(count, msize - 11)));
            return reply(T.READ + 1, tag, new Writer().u32(chunk.length).add(chunk).finish());
          }

          if (type === T.WRITE) {
            const fid = r.u32(), offset = r.u64(), count = r.u32(), payload = r.raw(count); r.done();
            const flags = opened.get(fid);
            if (flags !== undefined && (flags & 3) === 0) p9fail(errno.EACCES, 'file was opened read-only');
            if (offset > BigInt(MAX_FILE_BYTES) || offset + BigInt(payload.length) > BigInt(MAX_FILE_BYTES)) p9fail(errno.EFBIG, 'file exceeds the 8 MiB prototype limit');
            const written = await storageUpdate(storage, drive, (tree) => {
              const item = itemByFid(tree, fids, fid);
              if (item.type !== 'file') p9fail(errno.EISDIR, 'cannot write a folder');
              const current = decodeFile(item.content); const start = Number(offset);
              const next = new Uint8Array(Math.max(current.length, start + payload.length));
              next.set(current); next.set(payload, start);
              item.content = encodeFile(next, mimeForName(item.name)); item.size = next.length; item.date = Date.now();
              return payload.length;
            });
            return reply(T.WRITE + 1, tag, new Writer().u32(written).finish());
          }

          if (type === T.READDIR) {
            const fid = r.u32(), offset = r.u64(), count = r.u32(); r.done();
            const tree = await storage.load(drive), folder = itemByFid(tree, fids, fid);
            if (folder.type !== 'folder') p9fail(errno.ENOTDIR, 'readdir target is not a folder');
            const parent = tree[folder.parentId] || folder;
            const children = (folder.children || []).map((id) => tree[id]).filter((item) => item && !item.trash).sort((a, b) => a.name.localeCompare(b.name));
            const entries = [{ item: folder, name: '.', cookie: 1n }, { item: parent, name: '..', cookie: 2n }, ...children.map((item, index) => ({ item, name: item.name, cookie: BigInt(index + 3) }))];
            const data = new Writer(); let used = 0;
            for (const entry of entries) {
              if (entry.cookie <= offset) continue;
              const record = new Writer();
              addQid(record, tree, entry.item).u64(entry.cookie).u8(entry.item.type === 'folder' ? 4 : 8).string(entry.name);
              const bytes = record.finish();
              if (used + bytes.length > Math.min(count, msize - 11)) break;
              data.add(bytes); used += bytes.length;
            }
            const bytes = data.finish();
            return reply(T.READDIR + 1, tag, new Writer().u32(bytes.length).add(bytes).finish());
          }

          if (type === T.RENAMEAT) {
            const olddirfid = r.u32(), oldName = r.string(), newdirfid = r.u32(), newName = r.string(); r.done();
            if (!nameValid(oldName) || !nameValid(newName)) p9fail(errno.EINVAL, 'invalid rename name');
            await storageUpdate(storage, drive, (tree) => {
              const oldParent = itemByFid(tree, fids, olddirfid), newParent = itemByFid(tree, fids, newdirfid);
              if (oldParent.type !== 'folder' || newParent.type !== 'folder') p9fail(errno.ENOTDIR, 'rename parent is not a folder');
              const item = findChild(tree, oldParent, oldName);
              if (!item) p9fail(errno.ENOENT, 'rename source not found');
              const destination = findChild(tree, newParent, newName);
              if (destination?.id === item.id) return;
              if (destination) {
                if (item.type === 'folder' && destination.type !== 'folder') p9fail(errno.ENOTDIR, 'cannot replace a file with a folder');
                if (item.type !== 'folder' && destination.type === 'folder') p9fail(errno.EISDIR, 'cannot replace a folder with a file');
                if (destination.type === 'folder' && (destination.children || []).some((id) => tree[id] && !tree[id].trash)) p9fail(errno.ENOTEMPTY, 'rename destination folder is not empty');
              }
              let ancestor = newParent;
              while (ancestor) { if (ancestor.id === item.id) p9fail(errno.EINVAL, 'cannot move a folder into itself'); ancestor = ancestor.parentId ? tree[ancestor.parentId] : null; }
              if (destination) { destination.trash = true; destination.date = Date.now(); }
              oldParent.children = oldParent.children.filter((id) => id !== item.id);
              newParent.children ||= []; newParent.children.push(item.id);
              item.parentId = newParent.id; item.name = newName; item.date = Date.now();
            });
            return reply(T.RENAMEAT + 1, tag, new Uint8Array(0));
          }

          if (type === T.UNLINKAT) {
            const dirfid = r.u32(), name = r.string(), flags = r.u32(); r.done();
            await storageUpdate(storage, drive, (tree) => {
              const parent = itemByFid(tree, fids, dirfid);
              if (parent.type !== 'folder') p9fail(errno.ENOTDIR, 'unlink parent is not a folder');
              const item = findChild(tree, parent, name);
              if (!item) p9fail(errno.ENOENT, 'item to unlink not found');
              const removeDirectory = !!(flags & 0x200);
              if (removeDirectory && item.type !== 'folder') p9fail(errno.ENOTDIR, 'rmdir target is not a folder');
              if (!removeDirectory && item.type === 'folder') p9fail(errno.EISDIR, 'use rmdir for a folder');
              if (removeDirectory && (item.children || []).some((id) => tree[id] && !tree[id].trash)) p9fail(errno.ENOTEMPTY, 'folder is not empty');
              item.trash = true; item.date = Date.now();
            });
            return reply(T.UNLINKAT + 1, tag, new Uint8Array(0));
          }

          if (type === T.REMOVE) {
            const fid = r.u32(); r.done();
            await storageUpdate(storage, drive, (tree) => {
              const item = itemByFid(tree, fids, fid);
              if (item.id === 'root') p9fail(errno.EPERM, 'cannot remove filesystem root');
              if (item.type === 'folder' && (item.children || []).some((id) => tree[id] && !tree[id].trash)) p9fail(errno.ENOTEMPTY, 'folder is not empty');
              item.trash = true; item.date = Date.now();
            });
            fids.delete(fid); opened.delete(fid);
            return reply(T.REMOVE + 1, tag, new Uint8Array(0));
          }

          if (type === T.FSYNC) { r.u32(); r.u32(); r.done(); return reply(T.FSYNC + 1, tag, new Uint8Array(0)); }
          if (type === T.CLUNK) { const fid = r.u32(); r.done(); fids.delete(fid); opened.delete(fid); return reply(T.CLUNK + 1, tag, new Uint8Array(0)); }
          p9fail(errno.EOPNOTSUPP, `unsupported 9P request type ${type}`);
        } catch (error) {
          await failReply(tag, error);
        }
      };

      for await (const chunkValue of connection) {
        const chunk = chunkValue instanceof Uint8Array ? chunkValue : new Uint8Array(chunkValue);
        if (buffer.length + chunk.length > MAX_MESSAGE_BYTES * 2) p9fail(errno.EFBIG, '9P input buffer limit exceeded');
        buffer = concat([buffer, chunk], buffer.length + chunk.length);
        while (buffer.length >= 4) {
          const size = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength).getUint32(0, true);
          if (size < 7 || size > MAX_MESSAGE_BYTES || size > msize) p9fail(errno.EPROTO, 'invalid or oversized 9P message');
          if (buffer.length < size) break;
          const frame = buffer.slice(0, size); buffer = buffer.slice(size);
          await dispatch(frame);
        }
      }
      if (buffer.length) p9fail(errno.EPROTO, 'connection ended in the middle of a 9P message');
    } catch (error) {
      console.warn('[JSLinux prototype] 9P filesystem connection ended', error?.message || error);
      try { connection.close?.(); } catch (_) {}
    } finally {
      try { writer?.releaseLock(); } catch (_) {}
    }
  };
}

export function listenNinePFiles(stack, storage, drive = 'indexeddb', port = 564) {
  return startNinePListener(stack, port, createNinePFilesHandler(storage, drive));
}

async function startNinePListener(stack, port, handler) {
  const listener = await stack.tcp.listen({ port });
  let active = true;
  const connections = new Set();
  const jobs = new Set();
  const task = (async () => {
    try {
      for await (const connection of listener) {
        if (!active) { try { connection.close?.(); } catch (_) {} continue; }
        if (connections.size >= MAX_CONNECTIONS) { try { connection.close?.(); } catch (_) {} continue; }
        connections.add(connection);
        const job = Promise.resolve().then(() => handler(connection)).catch((error) => {
          console.warn(`[JSLinux prototype] 9P port ${port} handler failed`, error);
          try { connection.close?.(); } catch (_) {}
        }).finally(() => { connections.delete(connection); jobs.delete(job); });
        jobs.add(job);
      }
    } catch (error) { if (active) console.warn(`[JSLinux prototype] 9P listener ${port} ended`, error); }
  })();
  return {
    port, task,
    async close() {
      if (!active) return;
      active = false;
      try { await listener.close?.(); } catch (_) {}
      for (const connection of connections) { try { connection.close?.(); } catch (_) {} }
      await Promise.race([Promise.allSettled([...jobs]), new Promise((resolve) => setTimeout(resolve, 250))]);
    }
  };
}
