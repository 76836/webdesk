/**
 * Extended controller support for WebDesk v4.
 * - Guide / PS / Xbox button opens Games Launcher, then maximizes / toggles in-game menu
 * - Navigate in-game menu + quit confirm with D-pad / face buttons
 * - Experimental controller → keyboard/mouse remap into the games iframe
 */
(function () {
  'use strict';

  const LS_EXT = 'WebDesk_extended_controller';
  const LS_MAP = 'WebDesk_controller_map';

  let prevGuide = false;
  let prevButtons = {};
  let menuIndex = 0;
  let confirmFocus = 1; // 0 cancel, 1 ok
  let stickCooldown = 0;

  function enabled() {
    return localStorage.getItem(LS_EXT) === '1';
  }

  function loadMap() {
    try {
      return JSON.parse(localStorage.getItem(LS_MAP) || '{}') || {};
    } catch (_) {
      return {};
    }
  }

  function saveMap(map) {
    localStorage.setItem(LS_MAP, JSON.stringify(map || {}));
  }

  function gamesId() {
    const wm = window.WebDesk?.windowManager;
    if (!wm) return null;
    for (const [id, win] of wm.openWindows) {
      if (wm.isGamesApp(id)) return id;
    }
    return null;
  }

  function openOrFocusGames() {
    const wm = window.WebDesk?.windowManager;
    const am = window.WebDesk?.appManager;
    if (!wm) return null;
    let id = gamesId();
    if (!id) {
      // Prefer registered games app id
      let cfg = null;
      let gid = 'games';
      if (am?.apps) {
        for (const [aid, c] of am.apps) {
          if (c.gamesMode || /games launcher/i.test(c.title || '') || /\/games/i.test(c.url || '')) {
            gid = aid;
            cfg = c;
            break;
          }
        }
      }
      cfg = cfg || {
        title: 'Games Launcher',
        url: 'https://76836.github.io/games?embed=true',
        iconUrl: 'https://76836.github.io/webdesk/v4/apps/icons/games-launcher.svg',
        gamesMode: true,
        pinned: true
      };
      if (am && !am.apps.has(gid)) am.registerApp(gid, cfg);
      wm.createWindow(gid, am?.apps.get(gid) || cfg);
      id = gid;
    } else {
      const win = wm.openWindows.get(id);
      if (win?.state === 'minimized') wm.restoreWindow(id);
      if (win) {
        win.element.style.zIndex = ++wm.nextZIndex;
        win.taskbarIcon?.classList.add('active');
      }
    }
    return id;
  }

  function onGuidePress() {
    if (!enabled()) return;
    const wm = window.WebDesk?.windowManager;
    if (!wm) return;

    let id = gamesId();
    if (!id) {
      openOrFocusGames();
      return;
    }

    const win = wm.openWindows.get(id);
    if (!win) {
      openOrFocusGames();
      return;
    }

    if (win.state === 'minimized') {
      wm.restoreWindow(id);
      return;
    }

    if (!win.isMaximized) {
      wm.toggleMaximize(id);
      return;
    }

    // Maximized games mode — toggle in-game menu
    if (!win.element.classList.contains('games-mode')) {
      wm.applyGamesMode(id, true);
    }
    wm.ensureGamesMenu(id);
    const api = win._gamesMenuApi;
    if (api) {
      api.toggle();
      if (api.isOpen()) {
        menuIndex = 0;
        api.setHighlight(0);
      }
    }
  }

  function pressed(gp, i) {
    return !!(gp.buttons[i] && (gp.buttons[i].pressed || gp.buttons[i].value > 0.5));
  }

  function edge(gp, i) {
    const now = pressed(gp, i);
    const key = gp.index + ':' + i;
    const was = !!prevButtons[key];
    prevButtons[key] = now;
    return now && !was;
  }

  function dispatchToGamesIframe(type, init) {
    const id = gamesId();
    const win = window.WebDesk?.windowManager?.openWindows.get(id);
    const iframe = win?.element?.querySelector('iframe');
    if (!iframe) return;
    try {
      const doc = iframe.contentDocument;
      const winw = iframe.contentWindow;
      if (!doc || !winw) return;
      const target = doc.activeElement || doc.body || doc.documentElement;
      const ev = type.startsWith('key')
        ? new KeyboardEvent(type, { ...init, bubbles: true, cancelable: true })
        : new MouseEvent(type, { ...init, bubbles: true, cancelable: true, view: winw });
      target.dispatchEvent(ev);
      if (type.startsWith('key')) winw.dispatchEvent(ev);
    } catch (_) {
      // cross-origin — cannot inject
    }
  }

  function applyRemap(gp) {
    const map = loadMap();
    Object.keys(map).forEach((btnStr) => {
      const i = Number(btnStr);
      if (!Number.isFinite(i)) return;
      const binding = map[btnStr];
      if (!binding) return;
      if (!edge(gp, i)) return;
      if (binding.kind === 'key') {
        dispatchToGamesIframe('keydown', { key: binding.key, code: binding.code || binding.key });
        setTimeout(() => {
          dispatchToGamesIframe('keyup', { key: binding.key, code: binding.code || binding.key });
        }, 40);
      } else if (binding.kind === 'mouse') {
        const iframe = window.WebDesk?.windowManager?.openWindows.get(gamesId())?.element?.querySelector('iframe');
        let cx = 0, cy = 0;
        try {
          const r = iframe.getBoundingClientRect();
          cx = r.left + r.width / 2;
          cy = r.top + r.height / 2;
        } catch (_) {}
        dispatchToGamesIframe('mousedown', { clientX: cx, clientY: cy, button: binding.button || 0 });
        setTimeout(() => {
          dispatchToGamesIframe('mouseup', { clientX: cx, clientY: cy, button: binding.button || 0 });
          dispatchToGamesIframe('click', { clientX: cx, clientY: cy, button: binding.button || 0 });
        }, 40);
      }
    });
  }

  function navigateMenu(gp) {
    const id = gamesId();
    const win = window.WebDesk?.windowManager?.openWindows.get(id);
    if (!win) return;

    const confirm = win.element.querySelector('.games-confirm');
    if (confirm) {
      // A / Cross = confirm focus, B / Circle = cancel path
      if (edge(gp, 14) || (gp.axes[0] < -0.6 && performance.now() > stickCooldown)) {
        confirmFocus = 0; stickCooldown = performance.now() + 220;
      }
      if (edge(gp, 15) || (gp.axes[0] > 0.6 && performance.now() > stickCooldown)) {
        confirmFocus = 1; stickCooldown = performance.now() + 220;
      }
      const cancel = confirm.querySelector('.games-confirm-cancel');
      const ok = confirm.querySelector('.games-confirm-ok');
      if (cancel && ok) {
        cancel.classList.toggle('games-tile-focus', confirmFocus === 0);
        ok.classList.toggle('games-tile-focus', confirmFocus === 1);
      }
      if (edge(gp, 0)) { // A
        (confirmFocus === 1 ? ok : cancel)?.click();
      }
      if (edge(gp, 1)) { // B cancel
        cancel?.click();
      }
      return;
    }

    const api = win._gamesMenuApi;
    if (!api || !api.isOpen()) return;

    const tiles = api.getTiles();
    if (!tiles.length) return;

    const now = performance.now();
    let moved = false;
    if (edge(gp, 12) || (gp.axes[1] < -0.6 && now > stickCooldown)) {
      menuIndex = (menuIndex - 2 + tiles.length) % tiles.length;
      moved = true;
    }
    if (edge(gp, 13) || (gp.axes[1] > 0.6 && now > stickCooldown)) {
      menuIndex = (menuIndex + 2) % tiles.length;
      moved = true;
    }
    if (edge(gp, 14) || (gp.axes[0] < -0.6 && now > stickCooldown)) {
      menuIndex = (menuIndex - 1 + tiles.length) % tiles.length;
      moved = true;
    }
    if (edge(gp, 15) || (gp.axes[0] > 0.6 && now > stickCooldown)) {
      menuIndex = (menuIndex + 1) % tiles.length;
      moved = true;
    }
    if (moved) stickCooldown = now + 220;
    menuIndex = ((menuIndex % tiles.length) + tiles.length) % tiles.length;
    api.setHighlight(menuIndex);

    if (edge(gp, 0)) api.activateTile(menuIndex); // A
    if (edge(gp, 1)) api.close(); // B
  }

  function isGuide(gp) {
    // Standard: 16 = meta/guide. Some pads use 17. Also "home" on some Android.
    return pressed(gp, 16) || pressed(gp, 17);
  }

  function poll() {
    if (!enabled()) {
      requestAnimationFrame(poll);
      return;
    }
    if (window.WebDeskGamepadOwner) {
      requestAnimationFrame(poll);
      return;
    }
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    for (const gp of pads) {
      if (!gp) continue;
      const guide = isGuide(gp);
      if (guide && !prevGuide) onGuidePress();
      prevGuide = guide;

      navigateMenu(gp);
      applyRemap(gp);
    }
    // if no pads, clear guide edge state gently
    if (![...pads].some(Boolean)) prevGuide = false;

    requestAnimationFrame(poll);
  }

  function renderRemapPanel(panel, appId) {
    const map = loadMap();
    panel.innerHTML = '';
    panel.style.cssText = 'padding:10px;font:12px system-ui;color:#eee;max-height:220px;overflow:auto;';

    const title = document.createElement('div');
    title.textContent = 'Controller → key/mouse (experimental)';
    title.style.marginBottom = '8px';
    title.style.opacity = '0.85';
    panel.appendChild(title);

    const help = document.createElement('div');
    help.textContent = 'Click “Listen”, press a controller button, then type a key (or pick mouse).';
    help.style.opacity = '0.65';
    help.style.marginBottom = '10px';
    panel.appendChild(help);

    const list = document.createElement('div');
    Object.keys(map).sort((a, b) => Number(a) - Number(b)).forEach((btn) => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;justify-content:space-between;gap:8px;margin:4px 0;align-items:center;';
      const b = map[btn];
      row.innerHTML = `<span>Btn ${btn} → ${b.kind === 'key' ? ('key ' + b.key) : ('mouse ' + (b.button || 0))}</span>`;
      const del = document.createElement('button');
      del.type = 'button';
      del.textContent = '×';
      del.style.cssText = 'border:0;background:#522;color:#fff;border-radius:4px;cursor:pointer;padding:2px 8px;';
      del.onclick = (e) => {
        e.stopPropagation();
        delete map[btn];
        saveMap(map);
        renderRemapPanel(panel, appId);
      };
      row.appendChild(del);
      list.appendChild(row);
    });
    panel.appendChild(list);

    const listen = document.createElement('button');
    listen.type = 'button';
    listen.textContent = 'Listen for button…';
    listen.style.cssText = 'margin-top:8px;border:0;border-radius:8px;padding:8px 12px;background:#2563eb;color:#fff;cursor:pointer;width:100%;';
    listen.onclick = (e) => {
      e.stopPropagation();
      listen.textContent = 'Press a controller button…';
      const start = performance.now();
      const baseline = {};
      const pads = navigator.getGamepads?.() || [];
      for (const gp of pads) {
        if (!gp) continue;
        gp.buttons.forEach((b, i) => { baseline[gp.index + ':' + i] = !!(b.pressed || b.value > 0.5); });
      }
      const wait = () => {
        if (performance.now() - start > 8000) {
          listen.textContent = 'Listen for button…';
          return;
        }
        const gps = navigator.getGamepads?.() || [];
        for (const gp of gps) {
          if (!gp) continue;
          for (let i = 0; i < gp.buttons.length; i++) {
            if (i === 16 || i === 17) continue; // reserve guide
            const down = !!(gp.buttons[i].pressed || gp.buttons[i].value > 0.5);
            const key = gp.index + ':' + i;
            if (down && !baseline[key]) {
              listen.textContent = 'Btn ' + i + ' — press a keyboard key…';
              const onKey = (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                window.removeEventListener('keydown', onKey, true);
                map[String(i)] = { kind: 'key', key: ev.key, code: ev.code };
                saveMap(map);
                renderRemapPanel(panel, appId);
              };
              window.addEventListener('keydown', onKey, true);
              return;
            }
          }
        }
        requestAnimationFrame(wait);
      };
      requestAnimationFrame(wait);
    };
    panel.appendChild(listen);

    const mouseBtn = document.createElement('button');
    mouseBtn.type = 'button';
    mouseBtn.textContent = 'Map next button → left click';
    mouseBtn.style.cssText = 'margin-top:6px;border:0;border-radius:8px;padding:8px 12px;background:#333;color:#fff;cursor:pointer;width:100%;';
    mouseBtn.onclick = (e) => {
      e.stopPropagation();
      mouseBtn.textContent = 'Press controller button…';
      const start = performance.now();
      const wait = () => {
        if (performance.now() - start > 8000) {
          mouseBtn.textContent = 'Map next button → left click';
          return;
        }
        const gps = navigator.getGamepads?.() || [];
        for (const gp of gps) {
          if (!gp) continue;
          for (let i = 0; i < gp.buttons.length; i++) {
            if (i === 16 || i === 17) continue;
            if (edge(gp, i)) {
              map[String(i)] = { kind: 'mouse', button: 0 };
              saveMap(map);
              renderRemapPanel(panel, appId);
              return;
            }
          }
        }
        requestAnimationFrame(wait);
      };
      requestAnimationFrame(wait);
    };
    panel.appendChild(mouseBtn);
  }

  window.WebDeskController = {
    renderRemapPanel,
    isEnabled: enabled,
    openGames: openOrFocusGames
  };

  window.addEventListener('gamepadconnected', () => {});
  requestAnimationFrame(poll);
})();
