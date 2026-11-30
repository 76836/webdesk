/** Minimal WebDesk Files access (IndexedDB primary, local cf4 fallback). */
(function (g) {
  function mkFs() {
    return {
      root: { id: 'root', name: 'Root', type: 'folder', children: ['home'], starred: false, trash: false },
      home: { id: 'home', name: 'home', type: 'folder', children: [], parentId: 'root', starred: false, trash: false, date: Date.now() }
    };
  }
  function ensureHome(f) {
    if (!f.root) Object.assign(f, mkFs());
    if (!f.home) {
      f.home = { id: 'home', name: 'home', type: 'folder', children: [], parentId: 'root', starred: false, trash: false, date: Date.now() };
      if (!f.root.children.includes('home')) f.root.children.push('home');
    }
    if (!Array.isArray(f.home.children)) f.home.children = [];
  }
  function openDB() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('WebDeskFiles', 1);
      r.onupgradeneeded = (e) => e.target.result.createObjectStore('fs');
      r.onsuccess = (e) => res(e.target.result);
      r.onerror = () => rej(r.error);
    });
  }
  async function loadIdb() {
    try {
      const db = await openDB();
      const tx = db.transaction('fs', 'readonly');
      const req = tx.objectStore('fs').get('data');
      return await new Promise((resolve) => {
        req.onsuccess = () => {
          const d = req.result;
          resolve(d && d.root ? d : mkFs());
        };
        req.onerror = () => resolve(mkFs());
      });
    } catch (_) {
      return mkFs();
    }
  }
  async function saveIdb(d) {
    const db = await openDB();
    return new Promise((res, rej) => {
      const tx = db.transaction('fs', 'readwrite');
      tx.objectStore('fs').put(d, 'data');
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
  }
  function loadLocal() {
    let d = {};
    try { d = JSON.parse(localStorage.getItem('cf4') || '{}'); } catch (_) { d = {}; }
    if (!d.root) d = mkFs();
    ensureHome(d);
    return d;
  }
  function saveLocal(d) {
    const c = {};
    for (const k of Object.keys(d)) if (!d[k].isLegacy) c[k] = d[k];
    localStorage.setItem('cf4', JSON.stringify(c));
  }
  async function ensureFolder(f, parentId, name) {
    ensureHome(f);
    const parent = f[parentId];
    if (!parent || parent.type !== 'folder') throw new Error('bad parent');
    const existing = (parent.children || []).map((id) => f[id]).find((x) => x && x.type === 'folder' && x.name === name && !x.trash);
    if (existing) return existing.id;
    const id = 'f_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    f[id] = { id, name, type: 'folder', children: [], parentId, starred: false, trash: false, date: Date.now() };
    parent.children.push(id);
    return id;
  }
  async function savePhotoDataUrl(dataUrl, fileName) {
    // Prefer IndexedDB (larger); also mirror to local tree when small
    const f = await loadIdb();
    ensureHome(f);
    const camId = await ensureFolder(f, 'home', 'Camera');
    const id = 'f_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    const name = fileName || ('IMG_' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.jpg');
    f[id] = {
      id, name, type: 'file', content: dataUrl, size: dataUrl.length,
      parentId: camId, starred: false, trash: false, date: Date.now(), mime: 'image/jpeg'
    };
    f[camId].children.push(id);
    await saveIdb(f);
    try {
      if (dataUrl.length < 1.5 * 1024 * 1024) {
        const L = loadLocal();
        const localCam = await ensureFolder(L, 'home', 'Camera');
        L[id] = { ...f[id], parentId: localCam };
        if (!L[localCam].children.includes(id)) L[localCam].children.push(id);
        saveLocal(L);
      }
    } catch (_) {}
    return { id, name, folder: 'home/Camera' };
  }
  function collectImagesFromFs(f, out, seen) {
    ensureHome(f);
    Object.values(f).forEach((item) => {
      if (!item || item.type !== 'file' || item.trash) return;
      let c = item.content || '';
      if (item.isLegacy) {
        try { c = localStorage.getItem(item.name) || c; } catch (_) {}
      }
      const n = (item.name || '').toLowerCase();
      const isImg = (typeof c === 'string' && c.startsWith('data:image')) ||
        /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(n) ||
        (typeof c === 'string' && /^https?:/i.test(c) && /\.(png|jpe?g|gif|webp|bmp|svg)(\?|$)/i.test(c));
      if (!isImg) return;
      const key = item.id || (n + c.slice(0, 64));
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ ...item, content: c });
    });
  }
  async function listImages() {
    const out = [];
    const seen = new Set();
    try { collectImagesFromFs(await loadIdb(), out, seen); } catch (_) {}
    try { collectImagesFromFs(loadLocal(), out, seen); } catch (_) {}
    // Also scan raw localStorage for data:image blobs (legacy Files)
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k || k === 'cf4') continue;
        const v = localStorage.getItem(k) || '';
        if (typeof v === 'string' && v.startsWith('data:image')) {
          const key = 'ls:' + k;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({ id: key, name: k.split('/').pop() || k, type: 'file', content: v, date: 0 });
        }
      }
    } catch (_) {}
    out.sort((a, b) => (b.date || 0) - (a.date || 0));
    return out;
  }
  g.WebDeskMobileFS = { savePhotoDataUrl, listImages, loadIdb, mkFs };
})(window);
