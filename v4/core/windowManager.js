import WindowResizeManager from './windowResizeManager.js';

/** Normalize mouse/touch to client coordinates (touch acts like click-drag). */
function pointerClient(e) {
    if (e.touches && e.touches[0]) {
        return { x: e.touches[0].clientX, y: e.touches[0].clientY };
    }
    if (e.changedTouches && e.changedTouches[0]) {
        return { x: e.changedTouches[0].clientX, y: e.changedTouches[0].clientY };
    }
    return { x: e.clientX, y: e.clientY };
}


/** Shared log ring so native apps (Firefox) surface errors in the JS Console. */
(function installWebDeskLog() {
    if (window.WebDeskLog) return;
    const log = {
        max: 400,
        lines: [],
        subs: new Set(),
        write(level, src, msg) {
            const line = { t: Date.now(), level: level || 'log', src: src || 'app', msg: String(msg) };
            this.lines.push(line);
            while (this.lines.length > this.max) this.lines.shift();
            this.subs.forEach((fn) => { try { fn(line); } catch (_) {} });
        },
        on(fn) { this.subs.add(fn); return () => this.subs.delete(fn); },
        dump(n) { return this.lines.slice(-(n || 100)); }
    };
    window.WebDeskLog = log;
    ['log', 'warn', 'error', 'info'].forEach((level) => {
        const orig = console[level].bind(console);
        console[level] = (...args) => {
            orig(...args);
            try {
                const msg = args.map((a) => {
                    if (typeof a === 'string') return a;
                    if (a && typeof a === 'object' && a.message) return a.message;
                    try { return JSON.stringify(a); } catch (_) { return String(a); }
                }).join(' ');
                log.write(level, 'console', msg);
            } catch (_) {}
        };
    });
    window.addEventListener('error', (e) => {
        log.write('error', 'window', (e.message || 'error') + (e.filename ? ' @ ' + e.filename + ':' + e.lineno : ''));
    });
    window.addEventListener('unhandledrejection', (e) => {
        const r = e.reason;
        log.write('error', 'promise', r && r.message ? r.message : String(r));
    });
})();


/** Prevent app frames/scripts from reloading the whole desk (Firefox Android). */
(function installTopNavigationGuard() {
    if (window.__webdeskTopNavGuard) return;
    window.__webdeskTopNavGuard = true;
    const block = (why) => {
        try { console.warn('[WebDesk] blocked top navigation:', why); } catch (_) {}
        try { window.WebDeskLog?.write('warn', 'WebDesk', 'blocked top navigation: ' + why); } catch (_) {}
    };
    try {
        const proto = Location.prototype;
        for (const method of ['reload', 'replace', 'assign']) {
            const orig = proto[method];
            if (typeof orig !== 'function') continue;
            proto[method] = function (...args) {
                // Only block when a native/guard flag is set OR always block reload from nested contexts
                try {
                    if (method === 'reload') {
                        block('location.reload()');
                        return;
                    }
                    // replace/assign to a different document URL — block leaving /webdesk/
                    const next = args[0] != null ? String(args[0]) : '';
                    if (next && /^(https?:|\/\/)/i.test(next) && next.indexOf('/webdesk/') === -1) {
                        block(method + ' ' + next);
                        return;
                    }
                } catch (_) {}
                return orig.apply(this, args);
            };
        }
    } catch (e) {
        try { console.warn('[WebDesk] Location guard failed', e); } catch (_) {}
    }
    // Same-origin iframes can set parent.location — wrap window.location setter if possible
    try {
        window.addEventListener('message', (ev) => {
            const d = ev.data;
            if (!d || d.type !== 'WebDeskLog') return;
            try {
                window.WebDeskLog?.write(d.level || 'log', d.src || 'iframe', d.msg || '');
            } catch (_) {}
        });
    } catch (_) {}
})();

class WindowManager {
    constructor() {
        this.openWindows = new Map();
        this.nextZIndex = 100;
        this.appConfigs = new Map();
        this.pinnedApps = [];
        this.cascadeIndex = 0;
        this.activeWindowId = null;
        this.resizeManager = new WindowResizeManager(this);
        
        // Create snap preview element
        this.snapPreview = document.createElement('div');
        this.snapPreview.className = 'snap-preview';
        Object.assign(this.snapPreview.style, {
            position: 'fixed',
            border: '2px solid rgba(255,255,255,0.5)',
            background: 'rgba(255,255,255,0.2)',
            zIndex: 99999,
            pointerEvents: 'none',
            display: 'none',
            borderRadius: '8px',
            transition: 'all 0.15s ease-out'
        });
        document.body.appendChild(this.snapPreview);

        this.ensureContainers();
    }

    registerApp(id, config) {
        this.appConfigs.set(id, config);
        if (config.pinned) {
            if (!this.pinnedApps.includes(id)) {
                this.pinnedApps.push(id);
            }
            this.addTaskbarIcon(id, config);
        }
    }

    ensureContainers() {
        if (!document.querySelector('.launcher-grid')) {
            const grid = document.createElement('div');
            grid.className = 'launcher-grid';
            document.querySelector('.app-launcher-view')?.appendChild(grid);
        }
        if (!document.querySelector('.shelf-items-left')) {
            const shelf = document.createElement('div');
            shelf.className = 'shelf-items-left';
            document.querySelector('.shelf')?.insertBefore(shelf, document.querySelector('.status-area'));
        }
    }


    addTaskbarIcon(id, config) {
        let taskbarIcon = document.querySelector(`.shelf-item[data-app-id="${id}"]`);
        if (taskbarIcon) return taskbarIcon;

        taskbarIcon = document.createElement('div');
        taskbarIcon.className = 'shelf-item';
        taskbarIcon.dataset.appId = id;
        taskbarIcon.title = config.title;
        taskbarIcon.setAttribute('role', 'button');
        taskbarIcon.setAttribute('tabindex', '0');
        taskbarIcon.setAttribute('aria-label', config.title || id);
        this.setTaskbarIcon(taskbarIcon, config);

        const activateIcon = () => {
            const appConfig = this.appConfigs.get(id) || config;
            if (!appConfig) return;
            if (this.openWindows.has(id)) {
                this.toggleWindow(id);
            } else {
                this.createWindow(id, appConfig);
            }
        };
        taskbarIcon.onclick = activateIcon;
        taskbarIcon.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                activateIcon();
            }
        });

        taskbarIcon.addEventListener('contextmenu', (event) => {
            event.preventDefault();
            if (window.showAppContextMenu) {
                window.showAppContextMenu(event.pageX, event.pageY, id);
            }
        });

        document.querySelector('.shelf-items-left').appendChild(taskbarIcon);
        return taskbarIcon;
    }

    getNextWindowPosition() {
        const stepX = 34;
        const stepY = 28;
        const baseX = 56;
        const baseY = 36;
        const maxSteps = Math.max(4, Math.min(8, Math.floor((window.innerWidth - 420) / stepX)));
        const idx = this.cascadeIndex % Math.max(1, maxSteps);
        this.cascadeIndex += 1;
        let left = baseX + idx * stepX;
        let top = baseY + idx * stepY;
        const maxLeft = Math.max(20, window.innerWidth - 360);
        const maxTop = Math.max(20, window.innerHeight - 260);
        if (left > maxLeft) left = baseX + ((idx * stepX) % Math.max(stepX, maxLeft - baseX));
        if (top > maxTop) top = baseY + ((idx * stepY) % Math.max(stepY, maxTop - baseY));
        return { left: Math.round(left), top: Math.round(top) };
    }

    syncTaskbarIndicators() {
        document.querySelectorAll('.shelf-item[data-app-id]').forEach((icon) => {
            const id = icon.dataset.appId;
            const win = this.openWindows.get(id);
            icon.classList.toggle('running', Boolean(win));
            icon.classList.toggle('minimized', Boolean(win && win.state === 'minimized'));
            icon.classList.toggle('active-app', Boolean(win && win.state === 'open' && id === this.activeWindowId));
            icon.setAttribute('aria-pressed', win && win.state === 'open' && id === this.activeWindowId ? 'true' : 'false');
        });
        this.openWindows.forEach((win, id) => {
            win.element.classList.toggle('active', win.state === 'open' && id === this.activeWindowId);
        });
    }

    focusWindow(id) {
        const win = this.openWindows.get(id);
        if (!win || win.state !== 'open') return;
        win.element.style.zIndex = ++this.nextZIndex;
        this.activeWindowId = id;
        this.syncTaskbarIndicators();
    }

    createWindow(id, config) {
        const existingWindow = this.openWindows.get(id);
        if (existingWindow) {
            if (existingWindow.state === 'minimized') this.restoreWindow(id);
            else this.focusWindow(id);
            return;
        }

        const taskbarIcon = this.addTaskbarIcon(id, config);

        const windowEl = document.createElement('div');
        windowEl.className = 'app-window';
        windowEl.dataset.appId = id;
        windowEl.innerHTML = `
            <div class="title-bar">
                <span class="title">${config.title}</span>
                <div class="window-controls">
                    <span class="minimize" title="Minimize">−</span>
                    <span class="maximize" title="Maximize">□</span>
                    <span class="close" title="Close">×</span>
                </div>
            </div>
            <div class="app-content"></div>
        `;

        // Default half-screen for JS Console; honor config.size when set
        let sz = config.size;
        if (!sz && /jsconsole|javascript\s*console/i.test(String(id) + ' ' + String(config.title || ''))) {
            sz = { width: '50vw', height: '50vh' };
        }
        sz = sz || {};
        const w = sz.width || '800px';
        const h = sz.height || '600px';
        const pos = this.getNextWindowPosition();
        Object.assign(windowEl.style, {
            width: typeof w === 'number' ? w + 'px' : w,
            height: typeof h === 'number' ? h + 'px' : h,
            left: pos.left + 'px',
            top: pos.top + 'px',
            display: 'flex',
            zIndex: ++this.nextZIndex
        });

        const content = windowEl.querySelector('.app-content');
        content.style.display = 'flex';
        content.style.flexDirection = 'column';
        content.style.flex = '1';
        content.style.minHeight = '0';
        content.style.overflow = 'hidden';

        let launchUrl = config.url;
        try {
            const u = new URL(String(launchUrl), window.location.href);
            if (u.hostname === '76836.github.io' && /\/games\/?$/i.test(u.pathname)) {
                u.searchParams.set('embed', 'true');
                launchUrl = u.toString();
            }
        } catch (_) {}

        document.querySelector('.os-desktop').appendChild(windowEl);

        this.openWindows.set(id, {
            id,
            element: windowEl,
            taskbarIcon,
            state: 'open',
            isMaximized: false,
            oldRect: null,
            config,
            native: !!config.WDNative
        });

        this.activeWindowId = id;
        this.syncTaskbarIndicators();
        this.setupWindowEvents(id);
        this.resizeManager.setupResizeHandlers(windowEl);

        if (config.WDNative) {
            this.loadNativeApp(id, content, launchUrl).catch((err) => {
                console.error('[WebDesk WDNative]', err);
                content.innerHTML = '';
                const errEl = document.createElement('div');
                errEl.className = 'wd-native-error';
                errEl.style.cssText = 'padding:16px;color:#ff8a80;font:14px system-ui;';
                errEl.textContent = 'WDNative failed to load: ' + (err && err.message ? err.message : String(err));
                content.appendChild(errEl);
                // No iframe fallback for native apps — external shells may reload the top page
                try {
                    window.WebDeskLog?.write('error', 'WDNative', String(err && err.message || err));
                } catch (_) {}
            });
        } else {
            const iframe = document.createElement('iframe');
            iframe.src = launchUrl;
            iframe.frameBorder = '0';
            iframe.width = '100%';
            iframe.height = '100%';
            iframe.style.flex = '1';
            iframe.style.display = 'block';
            iframe.style.border = '0';
            // allow-scripts + allow-same-origin for app functionality; omit allow-top-navigation
            // Note: same-origin iframes can still script parent — Location guard above mitigates reload.
            iframe.setAttribute(
                'sandbox',
                'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads allow-pointer-lock'
            );
            iframe.setAttribute('allow', 'cross-origin-isolated; autoplay; clipboard-read; clipboard-write; fullscreen; gamepad');
            iframe.setAttribute('tabindex', '0');
            content.appendChild(iframe);

            const focusIframe = () => {
                try { iframe.focus({ preventScroll: true }); } catch (_) {
                    try { iframe.focus(); } catch (__) {}
                }
                try {
                    const doc = iframe.contentDocument;
                    if (doc && doc.body) doc.body.focus();
                } catch (_) {}
            };
            iframe.addEventListener('load', () => {
                try { window.WebDeskSelfDestruct?.installBridge?.(iframe); } catch (_) {}
                if (this.isGamesApp(id)) {
                    focusIframe();
                    windowEl.addEventListener('pointerdown', (ev) => {
                        if (ev.target.closest('.window-controls, .games-menu, .games-menu-btn, .games-fps, .games-confirm, .title-bar')) return;
                        focusIframe();
                    });
                }
            });

            if (this.isGamesApp(id)) {
                const maxOnLaunch = localStorage.getItem('WebDesk_maximize_games_on_launch');
                if (maxOnLaunch !== '0') {
                    requestAnimationFrame(() => {
                        try {
                            const btn = windowEl.querySelector('.maximize');
                            if (btn) btn.click();
                            else this.toggleMaximize(id);
                        } catch (_) {
                            try { this.toggleMaximize(id); } catch (__) {}
                        }
                        setTimeout(focusIframe, 80);
                    });
                }
            }
        }
    }

    absolutizeUrl(url, baseHref) {
        if (!url) return url;
        const t = String(url).trim();
        if (!t || t.startsWith('data:') || t.startsWith('blob:') || t.startsWith('javascript:') || t.startsWith('#')) return t;
        try { return new URL(t, baseHref).href; } catch (_) { return t; }
    }

    rewriteDocumentUrls(doc, baseHref) {
        const attrs = [
            ['src', 'script'], ['src', 'img'], ['src', 'audio'], ['src', 'video'], ['src', 'source'],
            ['src', 'embed'], ['src', 'iframe'], ['href', 'link'], ['href', 'a'],
            ['data', 'object'], ['poster', 'video']
        ];
        attrs.forEach(([attr, sel]) => {
            doc.querySelectorAll(sel + '[' + attr + ']').forEach((el) => {
                el.setAttribute(attr, this.absolutizeUrl(el.getAttribute(attr), baseHref));
            });
        });
        doc.querySelectorAll('[srcset]').forEach((el) => {
            const rewritten = el.getAttribute('srcset').split(',').map((part) => {
                const bits = part.trim().split(/\s+/);
                if (!bits[0]) return part;
                bits[0] = this.absolutizeUrl(bits[0], baseHref);
                return bits.join(' ');
            }).join(', ');
            el.setAttribute('srcset', rewritten);
        });
        // url(...) in inline style attributes
        doc.querySelectorAll('[style]').forEach((el) => {
            el.setAttribute('style', el.getAttribute('style').replace(/url\((['"]?)([^)'"]+)\1\)/gi, (_, q, u) => {
                return 'url(' + q + this.absolutizeUrl(u, baseHref) + q + ')';
            }));
        });
    }


    async loadNativeApp(id, contentEl, url) {
        contentEl.innerHTML = '';
        const loading = document.createElement('div');
        loading.className = 'wd-native-loading';
        loading.style.cssText = 'padding:16px;color:#afd3ff;font:13px system-ui;';
        loading.textContent = 'Loading native app…';
        contentEl.appendChild(loading);

        const res = await fetch(url, { mode: 'cors', credentials: 'omit', cache: 'no-cache' });
        if (!res.ok) throw new Error('HTTP ' + res.status + ' fetching ' + url);
        const html = await res.text();
        const baseHref = new URL(url, window.location.href).href;

        const parser = new DOMParser();
        const doc = parser.parseFromString(html, 'text/html');
        this.rewriteDocumentUrls(doc, baseHref);

        // Host lives in light DOM; all app CSS/markup stays in Shadow DOM (isolated).
        const host = document.createElement('div');
        host.className = 'wd-native-host';
        host.dataset.nativeUrl = baseHref;
        host.style.cssText = 'flex:1;min-height:0;width:100%;height:100%;overflow:hidden;position:relative;isolation:isolate;';

        const shadow = host.attachShadow({ mode: 'open' });

        // Base reset so app body/html styles don't rely on WebDesk page defaults
        const reset = document.createElement('style');
        reset.textContent = `
            :host {
                display: block;
                width: 100%;
                height: 100%;
                min-height: 0;
                overflow: auto;
                position: relative;
                box-sizing: border-box;
                /* Neutral shell — app styles own color/font/background; never paint WebDesk chrome */
                background: transparent;
                color: inherit;
                font: inherit;
            }
            :host *, :host *::before, :host *::after { box-sizing: border-box; }
            .wd-native-body {
                min-height: 100%;
                height: 100%;
                width: 100%;
                margin: 0;
            }
        `;
        shadow.appendChild(reset);

        // App styles only inside the shadow tree
        doc.querySelectorAll('link[rel="stylesheet"], style').forEach((node) => {
            shadow.appendChild(node.cloneNode(true));
        });

        const bodyWrap = document.createElement('div');
        bodyWrap.className = 'wd-native-body';
        // Apply body classes from source page for themes that target body.foo
        if (doc.body && doc.body.className) {
            bodyWrap.className = 'wd-native-body ' + doc.body.className;
        }
        Array.from(doc.body ? doc.body.childNodes : []).forEach((node) => {
            if (node.nodeName === 'SCRIPT') return;
            bodyWrap.appendChild(node.cloneNode(true));
        });
        shadow.appendChild(bodyWrap);

        contentEl.innerHTML = '';
        contentEl.appendChild(host);

        // Point common document lookups at this shadow tree for the life of the window
        // so app scripts keep working without leaking CSS to WebDesk.
        const shims = this.installNativeDocumentShims(shadow);
        const win = this.openWindows.get(id);
        if (win) {
            win.nativeRoot = host;
            win.nativeShadow = shadow;
            win.nativeShims = shims;
        }

        const scripts = Array.from(doc.querySelectorAll('script'));
        for (const old of scripts) {
            await new Promise((resolve) => {
                const s = document.createElement('script');
                Array.from(old.attributes).forEach((a) => {
                    if (a.name === 'src') s.src = this.absolutizeUrl(a.value, baseHref);
                    else s.setAttribute(a.name, a.value);
                });
                if (!old.src && old.textContent) s.textContent = old.textContent;
                let done = false;
                const finish = () => { if (!done) { done = true; resolve(); } };
                s.onload = finish;
                s.onerror = () => {
                    const src = s.src || '(inline)';
                    console.error('[WDNative] script failed:', src);
                    try { window.WebDeskLog?.write('error', 'WDNative', 'script failed: ' + src); } catch (_) {}
                    finish();
                };
                // Scripts run in page JS world; DOM queries shimmed into the shadow.
                host.appendChild(s);
                if (!s.src) finish();
            });
        }

        try {
            window.WebDeskLog?.write('info', 'WDNative', 'loaded ' + (url || id));
            window.WebDeskLog?.write('info', 'WDNative', 'crossOriginIsolated=' + !!window.crossOriginIsolated);
        } catch (_) {}
    }

    installNativeDocumentShims(shadow) {
        if (!this._nativeShimStack) this._nativeShimStack = [];
        const stack = this._nativeShimStack;

        const orig = {
            getElementById: document.getElementById.bind(document),
            querySelector: document.querySelector.bind(document),
            querySelectorAll: document.querySelectorAll.bind(document),
            getElementsByClassName: document.getElementsByClassName.bind(document),
            getElementsByTagName: document.getElementsByTagName.bind(document),
        };

        const topShadow = () => (stack.length ? stack[stack.length - 1].shadow : null);

        document.getElementById = (id) => {
            const sh = topShadow();
            if (sh) {
                try {
                    const n = sh.getElementById(id);
                    if (n) return n;
                } catch (_) {}
            }
            return orig.getElementById(id);
        };
        document.querySelector = (sel) => {
            const sh = topShadow();
            if (sh) {
                try {
                    const n = sh.querySelector(sel);
                    if (n) return n;
                } catch (_) {}
            }
            return orig.querySelector(sel);
        };
        document.querySelectorAll = (sel) => {
            const sh = topShadow();
            if (sh) {
                try {
                    const n = sh.querySelectorAll(sel);
                    if (n && n.length) return n;
                } catch (_) {}
            }
            return orig.querySelectorAll(sel);
        };

        const entry = { shadow, orig };
        // Only install orig overrides once; stack tracks active shadows
        if (stack.length === 0) {
            // already assigned above
        }
        stack.push(entry);

        return {
            shadow,
            uninstall: () => {
                const i = stack.indexOf(entry);
                if (i >= 0) stack.splice(i, 1);
                if (stack.length === 0) {
                    document.getElementById = orig.getElementById;
                    document.querySelector = orig.querySelector;
                    document.querySelectorAll = orig.querySelectorAll;
                }
            }
        };
    }


    setupWindowEvents(id) {
        const win = this.openWindows.get(id);
        const el = win.element;

        const bindCtrl = (sel, fn) => {
            const node = el.querySelector(sel);
            if (!node) return;
            // pointerup + click both fire on many devices — debounce so maximize
            // does not instantly toggle back.
            let last = 0;
            const run = (e) => {
                e.preventDefault();
                e.stopPropagation();
                const now = performance.now();
                if (now - last < 400) return;
                last = now;
                fn();
            };
            node.addEventListener('pointerup', run);
            node.addEventListener('click', run);
        };
        bindCtrl('.minimize', () => this.minimizeWindow(id));
        bindCtrl('.maximize', () => this.toggleMaximize(id));
        bindCtrl('.close', () => this.closeWindow(id));
        win.taskbarIcon.oncontextmenu = (event) => {
            event.preventDefault();
            if (window.showAppContextMenu) {
                window.showAppContextMenu(event.pageX, event.pageY, id);
            }
        };

        const focusWin = () => {
            if (win.state === 'open') this.focusWindow(id);
        };
        el.addEventListener('mousedown', focusWin);
        el.addEventListener('touchstart', focusWin, { passive: true });

        const titleBar = el.querySelector('.title-bar');
        const beginDrag = (e) => {
            // Never treat window controls or in-game menu as a drag
            if (e.target.closest('.window-controls, .games-menu, .games-menu-btn, .games-fps')) return;
            // Ignore multi-touch
            if (e.touches && e.touches.length > 1) return;

            // Games immersive mode: title islet is not a drag handle (avoids accidental exit)
            if (win.isMaximized && win.element.classList.contains('games-mode')) return;

            if (win.isMaximized) this.toggleMaximize(id);

            const pt = pointerClient(e);
            const startX = pt.x - el.offsetLeft;
            const startY = pt.y - el.offsetTop;

            this.resizeManager.overlay.style.display = 'block';
            this.resizeManager.overlay.style.pointerEvents = 'auto';
            this.resizeManager.overlay.style.cursor = 'move';

            const onMove = (moveEvent) => {
                const p = pointerClient(moveEvent);
                el.style.left = (p.x - startX) + 'px';
                el.style.top = (p.y - startY) + 'px';
                this.updateSnapPreview(p.x, p.y);
                if (moveEvent.cancelable) moveEvent.preventDefault();
            };

            const onUp = (upEvent) => {
                document.removeEventListener('mousemove', onMove);
                document.removeEventListener('mouseup', onUp);
                document.removeEventListener('touchmove', onMove);
                document.removeEventListener('touchend', onUp);
                document.removeEventListener('touchcancel', onUp);
                this.resizeManager.overlay.style.display = 'none';
                this.resizeManager.overlay.style.pointerEvents = 'none';
                this.snapPreview.style.display = 'none';
                const p = pointerClient(upEvent);
                this.checkSnap(id, p.x, p.y);
            };

            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp);
            document.addEventListener('touchmove', onMove, { passive: false });
            document.addEventListener('touchend', onUp);
            document.addEventListener('touchcancel', onUp);
            if (e.cancelable) e.preventDefault();
        };

        titleBar.addEventListener('mousedown', beginDrag);
        titleBar.addEventListener('touchstart', beginDrag, { passive: false });
    }

    updateSnapPreview(x, y) {
        const snap = this.getSnapAction(x, y);
        if (snap) {
            Object.assign(this.snapPreview.style, {
                display: 'block',
                left: snap.left + 'px',
                top: snap.top + 'px',
                width: snap.width + 'px',
                height: snap.height + 'px'
            });
        } else {
            this.snapPreview.style.display = 'none';
        }
    }

    getSnapAction(x, y) {
        const threshold = 15;
        const w = window.innerWidth;
        const h = window.innerHeight - 48;

        if (x < threshold && y < threshold) return { left: 0, top: 0, width: w/2, height: h/2 };
        if (x > w - threshold && y < threshold) return { left: w/2, top: 0, width: w/2, height: h/2 };
        if (x < threshold && y > h - threshold) return { left: 0, top: h/2, width: w/2, height: h/2 };
        if (x > w - threshold && y > h - threshold) return { left: w/2, top: h/2, width: w/2, height: h/2 };

        if (y < threshold) return { left: 0, top: 0, width: w, height: h/2 };
        if (y > h - threshold) return { left: 0, top: h/2, width: w, height: h/2 };
        if (x < threshold) return { left: 0, top: 0, width: w/2, height: h };
        if (x > w - threshold) return { left: w/2, top: 0, width: w/2, height: h };

        return null;
    }

    checkSnap(id, x, y) {
        const snap = this.getSnapAction(x, y);
        if (snap) {
            const win = this.openWindows.get(id);
            win.oldRect = {
                width: win.element.style.width,
                height: win.element.style.height,
                left: win.element.style.left,
                top: win.element.style.top
            };
            Object.assign(win.element.style, {
                left: snap.left + 'px',
                top: snap.top + 'px',
                width: snap.width + 'px',
                height: snap.height + 'px'
            });
        }
    }


    isGamesApp(id) {
        const win = this.openWindows.get(id);
        if (!win) return false;
        const cfg = win.config || {};
        if (cfg.gamesMode) return true;
        const url = String(cfg.url || '');
        const title = String(cfg.title || '').toLowerCase();
        if (title.includes('games launcher') || title === 'games') return true;
        if (/76836\.github\.io\/games(\?|$)/i.test(url)) return true;
        return false;
    }

    startGamesFps(id) {
        const win = this.openWindows.get(id);
        if (!win || win._fpsRaf) return;
        const label = win.element.querySelector('.games-fps');
        if (!label) return;
        let frames = 0;
        let last = performance.now();
        const tick = (now) => {
            if (!win.element.classList.contains('games-mode')) {
                win._fpsRaf = null;
                return;
            }
            frames++;
            if (now - last >= 500) {
                const fps = Math.round((frames * 1000) / (now - last));
                label.textContent = fps + ' FPS';
                frames = 0;
                last = now;
            }
            win._fpsRaf = requestAnimationFrame(tick);
        };
        win._fpsRaf = requestAnimationFrame(tick);
    }

    stopGamesFps(id) {
        const win = this.openWindows.get(id);
        if (!win) return;
        if (win._fpsRaf) {
            cancelAnimationFrame(win._fpsRaf);
            win._fpsRaf = null;
        }
    }

    removeGamesChrome(id) {
        const win = this.openWindows.get(id);
        if (!win) return;
        this.stopGamesFps(id);
        win.element.querySelectorAll('.games-fps, .games-menu-btn, .games-menu, .games-confirm').forEach((n) => n.remove());
    }

    closeOtherWindows(exceptId) {
        const ids = [...this.openWindows.keys()];
        ids.forEach((id) => {
            if (id !== exceptId) this.closeWindow(id);
        });
    }

    async runPingTest(menuEl) {
        const result = menuEl.querySelector('.games-ping-result');
        if (!result) return;
        result.textContent = 'Pinging…';
        const targets = [
            { name: 'Cloudflare', url: 'https://www.cloudflare.com/cdn-cgi/trace' },
            { name: 'GitHub', url: 'https://api.github.com' },
        ];
        const lines = [];
        for (const t of targets) {
            const t0 = performance.now();
            try {
                await fetch(t.url, { method: 'GET', mode: 'cors', cache: 'no-store' });
                const ms = Math.round(performance.now() - t0);
                lines.push(t.name + ': ' + ms + ' ms');
            } catch (_) {
                const ms = Math.round(performance.now() - t0);
                // CORS/opaque may still give timing
                lines.push(t.name + ': ~' + ms + ' ms (blocked/opaque)');
            }
        }
        result.textContent = lines.join(' · ');
    }

    showGamesConfirm(hostEl, { title, body, confirmLabel = 'Confirm', cancelLabel = 'Cancel' }) {
        return new Promise((resolve) => {
            const existing = hostEl.querySelector('.games-confirm');
            if (existing) existing.remove();

            const wrap = document.createElement('div');
            wrap.className = 'games-confirm';
            wrap.innerHTML = `
                <div class="games-confirm-card" role="dialog" aria-modal="true">
                    <div class="games-confirm-title"></div>
                    <div class="games-confirm-body"></div>
                    <div class="games-confirm-actions">
                        <button type="button" class="games-confirm-btn games-confirm-cancel"></button>
                        <button type="button" class="games-confirm-btn games-confirm-ok"></button>
                    </div>
                </div>
            `;
            wrap.querySelector('.games-confirm-title').textContent = title;
            wrap.querySelector('.games-confirm-body').textContent = body;
            wrap.querySelector('.games-confirm-cancel').textContent = cancelLabel;
            wrap.querySelector('.games-confirm-ok').textContent = confirmLabel;

            const finish = (val) => {
                wrap.remove();
                resolve(val);
            };
            wrap.querySelector('.games-confirm-cancel').onclick = (e) => {
                e.stopPropagation();
                finish(false);
            };
            wrap.querySelector('.games-confirm-ok').onclick = (e) => {
                e.stopPropagation();
                finish(true);
            };
            wrap.addEventListener('pointerdown', (e) => {
                if (e.target === wrap) {
                    e.stopPropagation();
                    finish(false);
                }
            });
            hostEl.appendChild(wrap);
            wrap.querySelector('.games-confirm-ok').focus();
        });
    }

    ensureGamesMenu(id) {
        const win = this.openWindows.get(id);
        if (!win) return;
        const controls = win.element.querySelector('.window-controls');
        const titleBar = win.element.querySelector('.title-bar');
        if (!controls || !titleBar) return;

        if (!controls.querySelector('.games-fps')) {
            const fps = document.createElement('span');
            fps.className = 'games-fps';
            fps.title = 'Frames per second';
            fps.textContent = '— FPS';
            controls.insertBefore(fps, controls.firstChild);
        }

        if (controls.querySelector('.games-menu-btn')) return;

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'games-menu-btn';
        btn.title = 'Game menu';
        btn.setAttribute('aria-label', 'Game menu');
        btn.textContent = '☰';
        const fps = controls.querySelector('.games-fps');
        if (fps && fps.nextSibling) controls.insertBefore(btn, fps.nextSibling);
        else controls.insertBefore(btn, controls.firstChild);

        const menu = document.createElement('div');
        menu.className = 'games-menu';
        menu.hidden = true;
        const extCtrl = localStorage.getItem('WebDesk_extended_controller') === '1';
        menu.innerHTML = `
            <div class="games-menu-grid">
                <button type="button" class="games-menu-tile" data-action="close-others" data-nav="0">
                    <span class="gmt-icon" aria-hidden="true">⧉</span>
                    <span class="gmt-label">Close others</span>
                    <span class="gmt-sub">Hide other apps</span>
                </button>
                <button type="button" class="games-menu-tile" data-action="fullscreen" data-nav="1">
                    <span class="gmt-icon" aria-hidden="true">⛶</span>
                    <span class="gmt-label">Fullscreen</span>
                    <span class="gmt-sub">Browser display</span>
                </button>
                <button type="button" class="games-menu-tile" data-action="ping" data-nav="2">
                    <span class="gmt-icon" aria-hidden="true">⌁</span>
                    <span class="gmt-label">Ping test</span>
                    <span class="gmt-sub">Check connection</span>
                </button>
                <button type="button" class="games-menu-tile games-menu-tile-danger" data-action="quit" data-nav="3">
                    <span class="gmt-icon" aria-hidden="true">⌂</span>
                    <span class="gmt-label">Quit game</span>
                    <span class="gmt-sub">Back to launcher</span>
                </button>
                ${extCtrl ? `<button type="button" class="games-menu-tile" data-action="remap" data-nav="4">
                    <span class="gmt-icon" aria-hidden="true">⌥</span>
                    <span class="gmt-label">Controller map</span>
                    <span class="gmt-sub">Experimental</span>
                </button>` : ''}
            </div>
            <div class="games-ping-result" hidden></div>
            <div class="games-remap-panel" hidden></div>
        `;
        titleBar.appendChild(menu);

        const openMenu = () => {
            menu.hidden = false;
            win._gamesMenuIgnoreUntil = performance.now() + 400;
        };
        const closeMenu = () => {
            menu.hidden = true;
            const pr = menu.querySelector('.games-ping-result');
            if (pr) { pr.hidden = true; pr.textContent = ''; }
        };
        const toggleMenu = () => {
            if (menu.hidden) openMenu();
            else closeMenu();
        };

        // ONE activation path only. pointerup+click+touchend together toggled open then closed.
        let lastToggleAt = 0;
        const onBtnActivate = (e) => {
            e.preventDefault();
            e.stopPropagation();
            const now = performance.now();
            if (now - lastToggleAt < 400) return;
            lastToggleAt = now;
            toggleMenu();
        };
        // pointerup covers mouse + most touch; preventDefault reduces synthetic click
        btn.addEventListener('pointerup', onBtnActivate);
        btn.addEventListener('click', onBtnActivate);

        const stopBubble = (e) => e.stopPropagation();
        btn.addEventListener('pointerdown', stopBubble);
        btn.addEventListener('mousedown', stopBubble);
        btn.addEventListener('touchstart', stopBubble, { passive: true });
        menu.addEventListener('pointerdown', stopBubble);
        menu.addEventListener('mousedown', stopBubble);
        menu.addEventListener('touchstart', stopBubble, { passive: true });
        menu.addEventListener('click', stopBubble);

        menu.querySelector('[data-action="close-others"]').onclick = (e) => {
            e.stopPropagation();
            this.closeOtherWindows(id);
            closeMenu();
        };
        menu.querySelector('[data-action="fullscreen"]').onclick = async (e) => {
            e.stopPropagation();
            try {
                if (!document.fullscreenElement) await document.documentElement.requestFullscreen();
                else await document.exitFullscreen();
            } catch (err) {
                console.warn('fullscreen failed', err);
            }
            closeMenu();
        };
        menu.querySelector('[data-action="ping"]').onclick = (e) => {
            e.stopPropagation();
            const pr = menu.querySelector('.games-ping-result');
            if (pr) pr.hidden = false;
            this.runPingTest(menu);
        };
        menu.querySelector('[data-action="quit"]').onclick = async (e) => {
            e.stopPropagation();
            closeMenu();
            const ok = await this.showGamesConfirm(win.element, {
                title: 'Quit game?',
                body: 'Return to the Games Launcher? Unsaved progress in the current game may be lost.',
                confirmLabel: 'Quit',
                cancelLabel: 'Stay'
            });
            if (!ok) return;
            const iframe = win.element.querySelector('iframe');
            const home = (win.config && win.config.url) || 'https://76836.github.io/games?embed=true';
            if (iframe) iframe.src = home;
        };

        const remapBtn = menu.querySelector('[data-action="remap"]');
        if (remapBtn) {
            remapBtn.onclick = (e) => {
                e.stopPropagation();
                const panel = menu.querySelector('.games-remap-panel');
                if (!panel) return;
                panel.hidden = !panel.hidden;
                if (!panel.hidden) {
                    try { window.WebDeskController?.renderRemapPanel?.(panel, id); } catch (_) {}
                }
            };
        }

        win._gamesMenuApi = {
            open: openMenu,
            close: closeMenu,
            toggle: toggleMenu,
            isOpen: () => !menu.hidden,
            menuEl: menu,
            getTiles: () => [...menu.querySelectorAll('.games-menu-tile')],
            activateTile: (i) => {
                const tiles = [...menu.querySelectorAll('.games-menu-tile')];
                if (tiles[i]) tiles[i].click();
            },
            setHighlight: (i) => {
                const tiles = [...menu.querySelectorAll('.games-menu-tile')];
                tiles.forEach((el, idx) => el.classList.toggle('games-tile-focus', idx === i));
            }
        };

        const onDoc = (ev) => {
            if (!win.element.classList.contains('games-mode')) {
                document.removeEventListener('pointerdown', onDoc, true);
                return;
            }
            if (menu.hidden) return;
            if (performance.now() < (win._gamesMenuIgnoreUntil || 0)) return;
            if (menu.contains(ev.target) || btn.contains(ev.target)) return;
            closeMenu();
        };
        document.addEventListener('pointerdown', onDoc, true);
        win._gamesMenuDocHandler = onDoc;
    }

    applyGamesMode(id, on) {
        const win = this.openWindows.get(id);
        if (!win || !this.isGamesApp(id)) return;
        const el = win.element;
        const desktop = document.querySelector('.os-desktop');
        if (on) {
            el.classList.add('games-mode');
            document.body.classList.add('webdesk-games-mode');
            if (desktop) desktop.classList.add('webdesk-games-mode');
            this.ensureGamesMenu(id);
            this.startGamesFps(id);
        } else {
            el.classList.remove('games-mode');
            this.removeGamesChrome(id);
            if (win._gamesMenuDocHandler) {
                document.removeEventListener('pointerdown', win._gamesMenuDocHandler, true);
                win._gamesMenuDocHandler = null;
            }
            let any = false;
            this.openWindows.forEach((w) => {
                if (w.element.classList.contains('games-mode')) any = true;
            });
            if (!any) {
                document.body.classList.remove('webdesk-games-mode');
                if (desktop) desktop.classList.remove('webdesk-games-mode');
            }
        }
    }

    toggleMaximize(id) {
        const win = this.openWindows.get(id);
        if (!win) return;
        const now = performance.now();
        if (win._maxToggleAt && now - win._maxToggleAt < 350) return;
        win._maxToggleAt = now;
        if (win.isMaximized) {
            Object.assign(win.element.style, win.oldRect || {});
            win.isMaximized = false;
            win.element.classList.remove('maximized');
            this.applyGamesMode(id, false);
        } else {
            win.oldRect = {
                width: win.element.style.width,
                height: win.element.style.height,
                left: win.element.style.left,
                top: win.element.style.top
            };
            const games = this.isGamesApp(id);
            Object.assign(win.element.style, {
                width: '100vw',
                height: games ? '100vh' : 'calc(100vh - 48px)',
                left: '0',
                top: '0'
            });
            win.isMaximized = true;
            win.element.classList.add('maximized');
            this.applyGamesMode(id, games);
        }
    }

    minimizeWindow(id) {
        const win = this.openWindows.get(id);
        if (!win) return;
        // Leave immersive/maximized chrome before hiding the window
        if (win.isMaximized) {
            if (win.element.classList.contains('games-mode')) {
                this.applyGamesMode(id, false);
            }
            if (win.oldRect) Object.assign(win.element.style, win.oldRect);
            win.element.classList.remove('maximized');
            win.isMaximized = false;
        }
        win.state = 'minimized';
        win.element.style.display = 'none';
        win.taskbarIcon.classList.remove('active');
        if (this.activeWindowId === id) {
            const openIds = [...this.openWindows.entries()]
                .filter(([, w]) => w.state === 'open')
                .sort((a, b) => (+b[1].element.style.zIndex || 0) - (+a[1].element.style.zIndex || 0));
            this.activeWindowId = openIds.length ? openIds[0][0] : null;
        }
        this.syncTaskbarIndicators();
    }

    restoreWindow(id) {
        const win = this.openWindows.get(id);
        if (!win) return;
        win.state = 'open';
        win.element.style.display = 'flex';
        this.focusWindow(id);
    }

    closeWindow(id) {
        const win = this.openWindows.get(id);
        if (!win) return;
        this.applyGamesMode(id, false);
        this.stopGamesFps(id);
        win.element.classList.remove('games-mode', 'maximized');
        const iframes = win.element.querySelectorAll('iframe');
        iframes.forEach(iframe => {
            const isFirefoxApp = String(id).toLowerCase() === 'webapp-firefox' ||
                String(win.config?.title || '').trim().toLowerCase() === 'firefox' ||
                /(?:^|\/)firefox\.html(?:[?#]|$)/i.test(String(win.config?.url || ''));
            if (isFirefoxApp) {
                try {
                    const frameWindow = iframe.contentWindow;
                    frameWindow?.WebDeskFirefox?.dispose?.();
                    frameWindow?.WebDeskTailscale?.releaseWisp?.(frameWindow);
                } catch (_) {}
            }
            try { iframe.contentWindow?.stop?.(); } catch (_) {}
            iframe.src = 'about:blank';
            iframe.remove();
        });
        if (win.nativeShims && typeof win.nativeShims.uninstall === 'function') {
            try { win.nativeShims.uninstall(); } catch (_) {}
            win.nativeShims = null;
        }
        win.element.querySelectorAll('.wd-native-host, .wd-native-root').forEach((n) => {
            n.querySelectorAll('script').forEach((s) => s.remove());
            n.remove();
        });
        win.element.remove();
        if (!this.pinnedApps?.includes(id)) {
            win.taskbarIcon.remove();
        }
        this.openWindows.delete(id);
        if (this.activeWindowId === id) {
            const openIds = [...this.openWindows.entries()]
                .filter(([, w]) => w.state === 'open')
                .sort((a, b) => (+b[1].element.style.zIndex || 0) - (+a[1].element.style.zIndex || 0));
            this.activeWindowId = openIds.length ? openIds[0][0] : null;
        }
        this.syncTaskbarIndicators();
    }

    toggleWindow(id) {
        const win = this.openWindows.get(id);
        if (!win) return;
        if (win.state === 'minimized') {
            this.restoreWindow(id);
        } else {
            this.minimizeWindow(id);
        }
    }

    generateIcon(title) {
        const letter = title.charAt(0).toUpperCase();
        const hue = Math.abs(title.split('').reduce((h, c) => h + c.charCodeAt(0), 0)) % 360;
        return `<svg viewBox="0 0 48 48" width="100%" height="100%"><circle cx="24" cy="24" r="22" fill="hsl(${hue}, 70%, 50%)" /><text x="50%" y="50%" dominant-baseline="central" text-anchor="middle" fill="#ffffff" font-size="24" font-family="sans-serif">${letter}</text></svg>`;
    }

    setTaskbarIcon(element, config) {
        element.title = config.title || element.title;
        element.setAttribute('aria-label', config.title || element.dataset.appId || 'App');
        if (config.iconUrl) {
            const img = document.createElement('img');
            img.src = config.iconUrl;
            img.style.width = '100%';
            img.style.height = '100%';
            img.style.objectFit = 'cover';
            img.style.borderRadius = '50%';
            img.addEventListener('error', () => {
                img.style.display = 'none';
                element.innerHTML = this.generateIcon(config.title);
            });
            element.innerHTML = '';
            element.appendChild(img);
        } else {
            element.innerHTML = this.generateIcon(config.title);
        }
    }
}

export default WindowManager;
