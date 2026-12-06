/**
 * WebDesk v4 desktop self-destruct overlay.
 * Shortcut: Ctrl + Shift + Alt + 0, then 0 again within 1s.
 * Wrong key (not 0/1 while active) exits the overlay cleanly.
 * Audio paths are silent.
 */
(function () {
  'use strict';

  const Z = 2147483000;
  let active = false;
  let pendingZero = false;
  let pendingTimer = null;
  let overlay = null;
  let rafId = 0;

  function isTypingTarget(t) {
    if (!t || !t.tagName) return false;
    const tag = t.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
    if (t.isContentEditable) return true;
    return false;
  }

  function onChordZero(e) {
    if (active) return;
    if (!(e.ctrlKey && e.shiftKey && e.altKey)) return;
    if (isTypingTarget(e.target)) return;
    if (e.key !== '0' && e.code !== 'Digit0' && e.code !== 'Numpad0') return;

    try {
      e.preventDefault();
      e.stopPropagation();
    } catch (_) {}

    if (pendingZero) {
      pendingZero = false;
      if (pendingTimer) clearTimeout(pendingTimer);
      pendingTimer = null;
      openSelfDestruct();
      return true;
    }

    pendingZero = true;
    pendingTimer = setTimeout(() => {
      pendingZero = false;
      pendingTimer = null;
    }, 1000);
    return true;
  }

  // Capture on window so we still see events before focused same-origin content
  window.addEventListener('keydown', onChordZero, true);
  document.addEventListener('keydown', onChordZero, true);

  // Same-origin iframes never bubble keys to the parent — bridge them
  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (!d || d.type !== 'webdesk-sd-key') return;
    onChordZero({
      key: d.key,
      code: d.code,
      ctrlKey: !!d.ctrlKey,
      shiftKey: !!d.shiftKey,
      altKey: !!d.altKey,
      target: document.body,
      preventDefault() {},
      stopPropagation() {}
    });
  });

  function installSdBridge(iframe) {
    if (!iframe || iframe.dataset.wdSdBridge === '1') return;
    iframe.dataset.wdSdBridge = '1';
    const hook = () => {
      try {
        const doc = iframe.contentDocument;
        if (!doc || doc.documentElement.dataset.wdSdHooked === '1') return;
        doc.documentElement.dataset.wdSdHooked = '1';
        doc.addEventListener('keydown', (e) => {
          if (!(e.ctrlKey && e.shiftKey && e.altKey)) return;
          if (e.key !== '0' && e.code !== 'Digit0' && e.code !== 'Numpad0') return;
          e.preventDefault();
          e.stopPropagation();
          window.parent.postMessage({
            type: 'webdesk-sd-key',
            key: e.key,
            code: e.code,
            ctrlKey: e.ctrlKey,
            shiftKey: e.shiftKey,
            altKey: e.altKey
          }, '*');
        }, true);
      } catch (_) {
        // cross-origin — cannot bridge keyboard
      }
    };
    iframe.addEventListener('load', hook);
    try { hook(); } catch (_) {}
  }

  // Observe new iframes (app windows)
  const mo = new MutationObserver((muts) => {
    muts.forEach((m) => {
      m.addedNodes.forEach((n) => {
        if (n.nodeType !== 1) return;
        if (n.tagName === 'IFRAME') installSdBridge(n);
        else if (n.querySelectorAll) n.querySelectorAll('iframe').forEach(installSdBridge);
      });
    });
  });
  try {
    mo.observe(document.documentElement, { childList: true, subtree: true });
  } catch (_) {}
  document.querySelectorAll('iframe').forEach(installSdBridge);

  window.WebDeskSelfDestruct = {
    open: () => openSelfDestruct(),
    installBridge: installSdBridge
  };

  function openSelfDestruct() {
    if (active) return;
    active = true;

    overlay = document.createElement('div');
    overlay.id = 'wd-self-destruct';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-label', 'Self destruct');
    overlay.innerHTML = [
      '<style>',
      '#wd-self-destruct{position:fixed;inset:0;z-index:' + Z + ';background:#000;cursor:none;font-family:monospace;overflow:hidden;}',
      '#wd-self-destruct canvas{display:block;width:100%;height:100%;}',
      '#wd-self-destruct .stress{position:absolute;inset:0;pointer-events:none;z-index:2;',
      'background:repeating-linear-gradient(45deg,transparent,transparent 15px,rgba(255,20,20,0.04) 15px,rgba(255,20,20,0.04) 30px);}',
      '</style>',
      '<canvas id="wd-sd-c"></canvas>',
      '<div class="stress" id="wd-sd-s1"></div>',
      '<div class="stress" id="wd-sd-s2"></div>'
    ].join('');
    document.body.appendChild(overlay);

    const canvas = overlay.querySelector('#wd-sd-c');
    const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    const stress1 = overlay.querySelector('#wd-sd-s1');
    const stress2 = overlay.querySelector('#wd-sd-s2');

    let W = 0;
    let H = 0;
    let frame = 0;
    let hexPairs = [];
    let inputBits = Array(8).fill('');
    let currentBit = 0;
    let halted = false;
    let crashMode = null;
    const workers = [];
    const videos = [];

    function resize() {
      W = canvas.width = window.innerWidth;
      H = canvas.height = window.innerHeight;
    }

    function initCodes() {
      hexPairs = Array.from({ length: 3 }, (_, i) => ({
        val: Math.floor(Math.random() * 256).toString(16).toUpperCase().padStart(2, '0'),
        color: ['#00ff41', '#ffe600', '#ff2020'][i]
      }));
      inputBits = Array(8).fill('');
      currentBit = 0;
      halted = false;
      crashMode = null;
    }

    async function clearStorage() {
      try { localStorage.clear(); } catch (e) {}
      try {
        const dbs = (await indexedDB.databases?.()) || [];
        for (const db of dbs) {
          if (db && db.name) indexedDB.deleteDatabase(db.name);
        }
      } catch (e) {}
    }

    function exitClean() {
      halted = true;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      window.removeEventListener('resize', resize);
      document.removeEventListener('keydown', onKey, true);

      for (const w of workers) {
        try { w.terminate(); } catch (e) {}
      }
      workers.length = 0;
      for (const v of videos) {
        try { v.pause(); v.removeAttribute('src'); v.load(); v.remove(); } catch (e) {}
      }
      videos.length = 0;

      try {
        if (document.fullscreenElement) document.exitFullscreen();
      } catch (e) {}

      if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
      overlay = null;
      active = false;
    }

    function tryCloseHard() {
      exitClean();
      try { window.close(); } catch (e) {}
      try { window.location.href = 'about:blank'; } catch (e) {}
    }

    function crashBlink() {
      if (crashMode) return;
      crashMode = 'blink';
      let idx = 0;
      const titles = Array(400).fill(0).map(() =>
        Array(200).fill(0).map(() => Math.random().toString(36)[2]).join('')
      );
      const t = setInterval(() => {
        for (let i = 0; i < 400; i++) document.title = titles[idx++ % titles.length];
      }, 1);
      setTimeout(() => {
        clearInterval(t);
        tryCloseHard();
      }, 2200);
    }

    async function redMeltdown() {
      if (crashMode) return;
      crashMode = 'freeze';

      const heavyWorkerCode = `
        self.onmessage = () => {
          while (true) {
            const arr = new Float64Array(1024 * 1024 * 8);
            for (let i = 0; i < arr.length; i++) {
              arr[i] = Math.sin(i) * Math.sqrt(i) * Math.random();
            }
            let sum = 0;
            for (let i = 0; i < arr.length; i += 7) sum += arr[i];
            postMessage(sum);
          }
        };
      `;
      const blob = new Blob([heavyWorkerCode], { type: 'application/javascript' });
      const url = URL.createObjectURL(blob);
      const workerCount = (navigator.hardwareConcurrency || 8) * 5;
      for (let i = 0; i < workerCount; i++) {
        try {
          const w = new Worker(url);
          w.postMessage('go');
          workers.push(w);
        } catch (e) {}
      }

      for (let i = 0; i < 12; i++) {
        const video = document.createElement('video');
        video.style.display = 'none';
        video.muted = true;
        video.volume = 0;
        video.loop = true;
        video.src = 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny_1080_10s.mp4';
        try { await video.play(); } catch (e) {}
        document.body.appendChild(video);
        videos.push(video);
      }

      setTimeout(() => {
        const memoryHog = [];
        try {
          for (let i = 0; i < 120; i++) {
            const huge = new Uint8Array(1024 * 1024 * 25);
            for (let j = 0; j < huge.length; j += 4096) huge[j] = Math.random() * 255;
            memoryHog.push(huge);
          }
        } catch (e) {}
        setInterval(() => {
          try {
            let sum = 0;
            for (let i = 0; i < 50; i++) {
              const arr = memoryHog[Math.floor(Math.random() * memoryHog.length)];
              if (arr) sum += arr[Math.floor(Math.random() * arr.length)];
            }
          } catch (e) {}
        }, 10);
      }, 800);

      // Audio path kept structurally but fully silent
      try {
        const audio = new (window.AudioContext || window.webkitAudioContext)();
        for (let i = 0; i < 40; i++) {
          const osc = audio.createOscillator();
          const gain = audio.createGain();
          osc.connect(gain).connect(audio.destination);
          osc.frequency.setValueAtTime(40 + Math.random() * 800, audio.currentTime);
          gain.gain.value = 0;
          osc.start();
        }
      } catch (e) {}

      setTimeout(() => {
        let intensity = 1;
        setInterval(() => {
          intensity = Math.min(intensity * 1.5, 50);
          drawLightGraphics(intensity);
        }, 1000 / 90);
      }, 1200);

      setInterval(() => {
        if (stress1) stress1.style.opacity = String(0.2 + Math.random() * 0.8);
        if (stress2) stress2.style.transform = 'rotate(' + (Math.random() * 360) + 'deg)';
      }, 40);
    }

    function drawLightGraphics() {
      if (!ctx) return;
      ctx.fillStyle = 'rgba(0,0,0,0.12)';
      ctx.fillRect(0, 0, W, H);
      ctx.strokeStyle = 'rgba(100,255,220,0.25)';
      ctx.lineWidth = 2;
      for (let i = 0; i < 60; i++) {
        ctx.beginPath();
        ctx.moveTo((frame * 3 + i * 20) % (W + 400) - 200, 0);
        ctx.quadraticCurveTo(W / 2, H / 2, (frame * 2 + i * 30) % (W + 300) - 150, H);
        ctx.stroke();
      }
    }

    async function handleComplete(bits) {
      const entered = parseInt(bits.join(''), 2);
      const g = parseInt(hexPairs[0].val, 16);
      const y = parseInt(hexPairs[1].val, 16);
      const r = parseInt(hexPairs[2].val, 16);

      await clearStorage();

      if (entered === g) tryCloseHard();
      else if (entered === y) setTimeout(crashBlink, 150);
      else if (entered === r) setTimeout(redMeltdown, 150);
      else {
        halted = true;
        setTimeout(exitClean, 1000);
      }
    }

    function onKey(e) {
      if (!active || halted || crashMode) return;
      e.preventDefault();
      e.stopPropagation();

      if (e.key === '0' || e.key === '1') {
        inputBits[currentBit] = e.key;
        currentBit++;
        if (currentBit >= 8) handleComplete(inputBits);
        return;
      }

      // Typo / unknown key — exit cleanly, keep user data
      halted = true;
      setTimeout(exitClean, 400);
    }

    function goFullscreen() {
      const el = document.documentElement;
      try {
        if (el.requestFullscreen) el.requestFullscreen({ navigationUI: 'hide' });
        else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
      } catch (e) {}
    }

    function loop() {
      frame++;
      if (crashMode === 'freeze') {
        rafId = requestAnimationFrame(loop);
        return;
      }

      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, W, H);

      const cx = W / 2;
      const cy = H / 2;

      if (frame % 40 < 20) {
        ctx.fillStyle = '#ff0000';
        ctx.font = 'bold 56px "Courier New", monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('SELF DESTRUCT', cx, cy - 180);
      }

      ctx.font = '38px "Courier New", monospace';
      const spacing = 190;
      for (let i = 0; i < 3; i++) {
        ctx.fillStyle = hexPairs[i].color;
        ctx.fillText(hexPairs[i].val, cx - spacing + i * spacing, cy - 70);
      }

      const cellW = 58;
      const cellH = 58;
      const gap = 9;
      const totalW = 8 * cellW + 7 * gap;
      const startX = cx - totalW / 2;
      const cellY = cy + 40;

      for (let i = 0; i < 8; i++) {
        const x = startX + i * (cellW + gap);
        ctx.strokeStyle = (i === currentBit && !halted) ? '#aaa' : '#444';
        ctx.lineWidth = 3;
        ctx.strokeRect(x, cellY, cellW, cellH);
        if (inputBits[i]) {
          ctx.fillStyle = '#eee';
          ctx.font = '36px "Courier New", monospace';
          ctx.fillText(inputBits[i], x + cellW / 2, cellY + cellH / 2);
        }
      }

      rafId = requestAnimationFrame(loop);
    }

    window.addEventListener('resize', resize);
    document.addEventListener('keydown', onKey, true);
    resize();
    initCodes();
    goFullscreen();
    loop();
  }
})();
