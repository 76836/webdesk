/** WebDesk Files bridge — matches v4/apps/files.html schema (cf4 + WebDeskFiles IDB). */
(function (g) {
  function mkFs() {
    return {
      root: { id: 'root', name: 'Root', type: 'folder', children: ['home'], starred: false, trash: false },
      home: { id: 'home', name: 'home', type: 'folder', children: [], parentId: 'root', starred: false, trash: false, date: Date.now() }
    };
  }
  function ensureHome(f) {
    if (!f || typeof f !== 'object') f = mkFs();
    if (!f.root) f.root = mkFs().root;
    if (!Array.isArray(f.root.children)) f.root.children = ['home'];
    if (!f.home) {
      f.home = { id: 'home', name: 'home', type: 'folder', children: [], parentId: 'root', starred: false, trash: false, date: Date.now() };
    }
    if (!Array.isArray(f.home.children)) f.home.children = [];
    if (!f.root.children.includes('home')) f.root.children.push('home');
    return f;
  }
  function openDB() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('WebDeskFiles', 1);
      r.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('fs')) db.createObjectStore('fs');
      };
      r.onsuccess = (e) => res(e.target.result);
      r.onerror = () => rej(r.error || new Error('idb open failed'));
    });
  }
  async function loadIdb() {
    try {
      const db = await openDB();
      const tx = db.transaction('fs', 'readonly');
      const req = tx.objectStore('fs').get('data');
      const d = await new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      return ensureHome(d && d.root ? d : mkFs());
    } catch (_) {
      return mkFs();
    }
  }
  async function saveIdb(d) {
    ensureHome(d);
    const db = await openDB();
    await new Promise((res, rej) => {
      const tx = db.transaction('fs', 'readwrite');
      tx.objectStore('fs').put(d, 'data');
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error || new Error('idb abort'));
    });
  }
  function loadLocal() {
    let d = {};
    try { d = JSON.parse(localStorage.getItem('cf4') || '{}'); } catch (_) { d = {}; }
    return ensureHome(d && d.root ? d : mkFs());
  }
  function saveLocal(d) {
    ensureHome(d);
    const c = {};
    for (const k of Object.keys(d)) {
      if (d[k] && !d[k].isLegacy) c[k] = d[k];
    }
    localStorage.setItem('cf4', JSON.stringify(c));
  }
  function ensureFolderSync(f, parentId, name) {
    ensureHome(f);
    const parent = f[parentId];
    if (!parent || parent.type !== 'folder') throw new Error('bad parent ' + parentId);
    if (!Array.isArray(parent.children)) parent.children = [];
    const existing = parent.children.map((id) => f[id]).find((x) => x && x.type === 'folder' && x.name === name && !x.trash);
    if (existing) return existing.id;
    const id = 'f_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    f[id] = { id, name, type: 'folder', children: [], parentId, starred: false, trash: false, date: Date.now() };
    parent.children.push(id);
    return id;
  }
  async function saveMedia(dataUrl, fileName, mime) {
    if (!dataUrl || typeof dataUrl !== 'string') throw new Error('empty media');
    const name = fileName || ('MEDIA_' + Date.now());
    const id = 'f_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    const folderName = (mime || '').startsWith('video/') ? 'Movies' : 'Camera';
    const record = {
      id, name, type: 'file', content: dataUrl, size: dataUrl.length,
      parentId: null, starred: false, trash: false, date: Date.now(), mime: mime || 'application/octet-stream'
    };
    // Always write IndexedDB (primary for large media)
    const f = await loadIdb();
    const folderId = ensureFolderSync(f, 'home', folderName);
    record.parentId = folderId;
    f[id] = record;
    if (!f[folderId].children.includes(id)) f[folderId].children.push(id);
    await saveIdb(f);
    // Mirror to local when under ~1.2MB so Files "local" drive sees it too
    try {
      if (dataUrl.length < 1.2 * 1024 * 1024) {
        const L = loadLocal();
        const lf = ensureFolderSync(L, 'home', folderName);
        L[id] = { ...record, parentId: lf };
        if (!L[lf].children.includes(id)) L[lf].children.push(id);
        saveLocal(L);
      }
    } catch (e) {
      console.warn('[WebDeskMobileFS] local mirror skipped', e);
    }
    try {
      window.parent && window.parent.postMessage({
        type: 'webdesk:notify',
        title: folderName === 'Movies' ? 'Video saved' : 'Photo saved',
        body: name,
        level: 'info',
        source: 'camera'
      }, '*');
    } catch (_) {}
    return { id, name, folder: 'home/' + folderName };
  }
  async function savePhotoDataUrl(dataUrl, fileName) {
    return saveMedia(dataUrl, fileName || ('IMG_' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.jpg'), 'image/jpeg');
  }
  async function saveVideoDataUrl(dataUrl, fileName) {
    return saveMedia(dataUrl, fileName || ('VID_' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.webm'), 'video/webm');
  }
  function isImageItem(item, content) {
    const c = content || item.content || '';
    const n = (item.name || '').toLowerCase();
    if (typeof c === 'string' && c.startsWith('data:image')) return true;
    if (/\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(n)) return true;
    if (item.mime && String(item.mime).startsWith('image/')) return true;
    return false;
  }
  function isVideoItem(item, content) {
    const c = content || item.content || '';
    const n = (item.name || '').toLowerCase();
    if (typeof c === 'string' && c.startsWith('data:video')) return true;
    if (/\.(webm|mp4|mov|m4v|ogg)$/i.test(n)) return true;
    if (item.mime && String(item.mime).startsWith('video/')) return true;
    return false;
  }
  function collect(f, out, seen, kind) {
    ensureHome(f);
    Object.keys(f).forEach((key) => {
      const item = f[key];
      if (!item || item.type !== 'file' || item.trash) return;
      let c = item.content || '';
      if (item.isLegacy) {
        try { c = localStorage.getItem(item.name) || c; } catch (_) {}
      }
      const ok = kind === 'video' ? isVideoItem(item, c) : isImageItem(item, c);
      if (!ok) return;
      const id = item.id || key;
      if (seen.has(id)) return;
      seen.add(id);
      out.push({ ...item, id, content: c });
    });
  }
  async function listImages() {
    const out = [];
    const seen = new Set();
    try { collect(await loadIdb(), out, seen, 'image'); } catch (_) {}
    try { collect(loadLocal(), out, seen, 'image'); } catch (_) {}
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k || k === 'cf4') continue;
        const v = localStorage.getItem(k) || '';
        if (v.startsWith('data:image')) {
          const id = 'ls:' + k;
          if (seen.has(id)) continue;
          seen.add(id);
          out.push({ id, name: k.split('/').pop() || k, type: 'file', content: v, date: 0 });
        }
      }
    } catch (_) {}
    out.sort((a, b) => (b.date || 0) - (a.date || 0));
    return out;
  }
  async function listVideos() {
    const out = [];
    const seen = new Set();
    try { collect(await loadIdb(), out, seen, 'video'); } catch (_) {}
    try { collect(loadLocal(), out, seen, 'video'); } catch (_) {}
    out.sort((a, b) => (b.date || 0) - (a.date || 0));
    return out;
  }
  g.WebDeskMobileFS = {
    savePhotoDataUrl, saveVideoDataUrl, saveMedia, listImages, listVideos, loadIdb, loadLocal, mkFs
  };
})(window);
