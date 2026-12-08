/**
 * WebDesk COI — register root /enable-threads.js (scope /) and ONLY navigate
 * after the worker is activated and controlling (or ready to control).
 *
 * Reloading too early is the usual failure mode: register() resolves before
 * install/activate finish, so the next document never gets COOP/COEP.
 */
(function () {
  const KEY = "WebDesk_coi_enabled";
  const RELOAD_KEY = "WebDesk_coi_reloads";
  const FAIL_KEY = "WebDesk_coi_failed";
  const MAX = 2;
  // SW lives under WebDesk so scope is /webdesk/ (not site root)
  const ROOT_SW = new URL("/webdesk/v4/enable-threads.js", location.origin).href;
  const ROOT_SCOPE = new URL("/webdesk/v4/", location.origin).href;

  const log = (...a) => console.log("[WebDesk COI]", ...a);
  const warn = (...a) => console.warn("[WebDesk COI]", ...a);

  function wantCoi() {
    return localStorage.getItem(KEY) === "1";
  }
  function getReloads() {
    return parseInt(sessionStorage.getItem(RELOAD_KEY) || "0", 10) || 0;
  }
  function setReloads(n) {
    sessionStorage.setItem(RELOAD_KEY, String(n));
  }

  async function hardNavigate(reason) {
    const why = reason || "unspecified";
    const stack = new Error("hardNavigate").stack || "";
    try {
      sessionStorage.setItem(
        "WebDesk_last_nav",
        JSON.stringify({ t: Date.now(), why: why, stack: stack, href: location.href })
      );
    } catch (_) {}
    log("hardNavigate reason=", why);
    log("waiting 1s before location.replace…");
    await wait(1000);
    // Native Firefox debugging: do not tear down the desk mid-session
    if (window.__webdeskFirefoxNative) {
      warn("skipped hardNavigate — Firefox native session active (", why, ")");
      return;
    }
    const u = new URL(location.href);
    u.searchParams.delete("_coi");
    u.searchParams.set("_coi", String(Date.now()));
    log("location.replace", u.pathname + u.search);
    location.replace(u.pathname + u.search + u.hash);
  }

  function workerState(worker) {
    return new Promise((resolve) => {
      if (!worker) return resolve(null);
      if (worker.state === "activated" || worker.state === "redundant") {
        return resolve(worker.state);
      }
      worker.addEventListener("statechange", function onChange() {
        log("worker state →", worker.state);
        if (worker.state === "activated" || worker.state === "redundant") {
          worker.removeEventListener("statechange", onChange);
          resolve(worker.state);
        }
      });
    });
  }

  function wait(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  /** Persist storage so Firefox Android keeps the service worker. */
  async function requestStorage() {
    try {
      if (navigator.storage && navigator.storage.persist) {
        let persisted = false;
        try {
          persisted = !!(await navigator.storage.persisted());
        } catch (_) {}
        if (persisted) {
          log("storage already persisted");
        } else {
          const ok = await navigator.storage.persist();
          log("storage.persist →", ok);
        }
      } else {
        log("navigator.storage.persist not available");
      }
    } catch (e) {
      warn("storage.persist failed", e);
    }
    try {
      if (typeof document.requestStorageAccess === "function") {
        await document.requestStorageAccess();
        log("requestStorageAccess granted");
      }
    } catch (e) {
      log("requestStorageAccess skipped/denied", e && e.message ? e.message : e);
    }
  }

  async function listRegs() {
    if (!("serviceWorker" in navigator)) return [];
    return navigator.serviceWorker.getRegistrations();
  }

  function urls(reg) {
    return [reg.active, reg.waiting, reg.installing].filter(Boolean).map((w) => w.scriptURL);
  }

  async function unregisterCompetitors() {
    const regs = await listRegs();
    for (const reg of regs) {
      const u = urls(reg);
      const isOurs =
        u.some((x) => /\/webdesk\/(v4\/)?enable-threads\.js/i.test(x)) &&
        (reg.scope === ROOT_SCOPE || reg.scope === location.origin + "/webdesk/v4/" || reg.scope === location.origin + "/webdesk/");
      if (isOurs) {
        log("keeping root enable-threads", reg.scope);
        continue;
      }
      try {
        await reg.unregister();
        log("unregistered competitor", reg.scope, u.join(", "));
      } catch (e) {
        warn("unregister failed", e);
      }
    }
  }

  /**
   * Full registration pipeline:
   * register → wait installing/waiting → activated → ready → controller (or claim window)
   */
  async function ensureRootSwActive() {
    if (!("serviceWorker" in navigator)) {
      throw new Error("serviceWorker not supported");
    }

    await requestStorage();

    // 1) Prove the script is fetchable (helps catch 404/HTML errors early)
    const probe = await fetch(ROOT_SW, { cache: "no-store" });
    if (!probe.ok) {
      throw new Error("ROOT_SW HTTP " + probe.status + " " + ROOT_SW);
    }
    const ct = probe.headers.get("content-type") || "";
    log("SW script OK", probe.status, ct, ROOT_SW);

    await unregisterCompetitors();
    // Let the browser drop old controllers briefly
    await wait(100);

    // 2) Register with site-wide scope
    log("registering…");
    const reg = await navigator.serviceWorker.register(ROOT_SW, {
      scope: ROOT_SCOPE,
      updateViaCache: "none",
    });
    log("register resolved", "scope=", reg.scope, "installing=", !!reg.installing, "waiting=", !!reg.waiting, "active=", !!reg.active);

    // 3) Wait for a worker to reach activated
    let worker = reg.installing || reg.waiting || reg.active;
    if (reg.installing) {
      log("waiting for installing worker…");
      await workerState(reg.installing);
    }
    if (reg.waiting) {
      log("waiting worker present — skipWaiting via message if supported");
      try {
        reg.waiting.postMessage({ type: "SKIP_WAITING" });
      } catch (_) {}
      // enable-threads calls skipWaiting on install; still wait
      await workerState(reg.waiting);
    }
    if (reg.active) {
      log("active worker", reg.active.scriptURL, reg.active.state);
    }

    // 4) serviceWorker.ready === active worker for this scope
    const ready = await navigator.serviceWorker.ready;
    log("serviceWorker.ready", ready.scope, ready.active?.scriptURL, ready.active?.state);

    // 5) clients.claim should make us controller; wait for it
    if (!navigator.serviceWorker.controller) {
      log("no controller yet — waiting up to 8s for controllerchange");
      await Promise.race([
        new Promise((resolve) => {
          navigator.serviceWorker.addEventListener(
            "controllerchange",
            () => {
              log("controllerchange", navigator.serviceWorker.controller?.scriptURL);
              resolve();
            },
            { once: true }
          );
        }),
        wait(8000),
      ]);
    }

    // 6) Extra settle time so the SW fetch handler is actually live
    await wait(250);

    const ctrl = navigator.serviceWorker.controller;
    log(
      "final controller=",
      ctrl ? ctrl.scriptURL : null,
      "isolated=",
      window.crossOriginIsolated
    );

    return {
      reg,
      controlled: !!(ctrl && /webdesk\/(v4\/)?enable-threads\.js/i.test(ctrl.scriptURL)),
      controller: ctrl ? ctrl.scriptURL : null,
    };
  }

  async function unregisterIsolation() {
    const regs = await listRegs();
    for (const reg of regs) {
      if (urls(reg).some((u) => /enable-threads|coi-sw|\/sw\.js/i.test(u))) {
        try {
          await reg.unregister();
          log("unregistered", reg.scope);
        } catch (_) {}
      }
    }
  }

  window.WebDeskCOI = {
    KEY,
    isEnabled: wantCoi,
    isIsolated: () => !!window.crossOriginIsolated,
    rootSw: ROOT_SW,
    async setEnabled(on) {
      localStorage.setItem(KEY, on ? "1" : "0");
      sessionStorage.removeItem(RELOAD_KEY);
      sessionStorage.removeItem(FAIL_KEY);
      if (!on) {
        await unregisterIsolation();
        hardNavigate("coi-setEnabled-off");
        return;
      }
      try {
        const r = await ensureRootSwActive();
        log("setEnabled result", r);
      } catch (e) {
        console.error("[WebDesk COI] enable failed", e);
      }
      // Document that called register is often still non-isolated until navigation
      hardNavigate("legacy");
    },
    consumeFailureFlag() {
      const f = sessionStorage.getItem(FAIL_KEY) === "1";
      if (f) sessionStorage.removeItem(FAIL_KEY);
      return f;
    },
    async debug() {
      const regs = await listRegs();
      return {
        want: wantCoi(),
        isolated: !!window.crossOriginIsolated,
        controller: navigator.serviceWorker?.controller?.scriptURL || null,
        rootSw: ROOT_SW,
        reloads: getReloads(),
        regs: regs.map((r) => ({
          scope: r.scope,
          active: r.active?.scriptURL,
          activeState: r.active?.state,
          waiting: r.waiting?.scriptURL,
          installing: r.installing?.scriptURL,
        })),
      };
    },
  };

  function cleanUrlQuietly() {
    try {
      if (!window.crossOriginIsolated) return;
      const u = new URL(location.href);
      if (!u.searchParams.has("_coi")) return;
      u.searchParams.delete("_coi");
      history.replaceState(null, "", u.pathname + u.search + u.hash);
    } catch (_) {}
  }

  // A server may already send isolation headers, in which case the normal
  // registration pipeline below is skipped. Still install V4's cache worker
  // and warm the public desktop/Firefox startup files for later offline use.
  async function prepareOfflineShell() {
    if (!navigator.serviceWorker) return;
    try {
      const reg = await navigator.serviceWorker.register(ROOT_SW, { scope: ROOT_SCOPE, updateViaCache: "none" });
      if (reg.installing) await workerState(reg.installing);
      if (reg.waiting) {
        reg.waiting.postMessage({ type: "SKIP_WAITING" });
        await workerState(reg.waiting);
      }
      const ready = await navigator.serviceWorker.ready;
      const active = ready.active || reg.active;
      if (active && navigator.serviceWorker.controller !== active) {
        await new Promise((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            navigator.serviceWorker.removeEventListener("controllerchange", changed);
            resolve();
          };
          const changed = () => finish();
          const timer = setTimeout(finish, 8000);
          navigator.serviceWorker.addEventListener("controllerchange", changed);
        });
      }
      const worker = navigator.serviceWorker.controller;
      if (!worker || worker.scriptURL !== ROOT_SW || typeof MessageChannel !== "function") {
        warn("offline cache worker did not take control");
        return;
      }
      const result = await new Promise((resolve, reject) => {
        const channel = new MessageChannel();
        const timer = setTimeout(() => {
          channel.port1.close();
          reject(new Error("offline cache warm-up timed out"));
        }, 120000);
        channel.port1.onmessage = (event) => {
          clearTimeout(timer);
          channel.port1.close();
          resolve(event.data);
        };
        try {
          worker.postMessage({ type: "PRIME_OFFLINE_SHELL" }, [channel.port2]);
        } catch (error) {
          clearTimeout(timer);
          channel.port1.close();
          reject(error);
        }
      });
      if (result?.error) throw new Error(result.error);
      log("offline startup cache warm-up", result);
    } catch (e) {
      warn("offline startup cache warm-up unavailable", e);
    }
  }

  // -------- boot --------
  try {
    const last = sessionStorage.getItem("WebDesk_last_nav");
    if (last) console.warn("[WebDesk COI] previous navigation:", last);
  } catch (_) {}

  if (!wantCoi()) {
    listRegs().then(async (regs) => {
      const iso = regs.some((r) => urls(r).some((u) => /enable-threads|coi-sw/i.test(u)));
      if (iso) {
        await unregisterIsolation();
        if (sessionStorage.getItem("WebDesk_coi_cleanup") !== "1") {
          sessionStorage.setItem("WebDesk_coi_cleanup", "1");
          hardNavigate("coi-cleanup-unregister");
        }
      } else {
        sessionStorage.removeItem("WebDesk_coi_cleanup");
      }
    });
    return;
  }

  // Feature ON
  if (window.crossOriginIsolated) {
    sessionStorage.removeItem(RELOAD_KEY);
    sessionStorage.removeItem(FAIL_KEY);
    cleanUrlQuietly();
    log("crossOriginIsolated OK");
    prepareOfflineShell();
    return;
  }

  const n = getReloads();
  if (n >= MAX) {
    sessionStorage.setItem(FAIL_KEY, "1");
    sessionStorage.removeItem(RELOAD_KEY);
    warn("gave up after", MAX, "attempts; controller=", navigator.serviceWorker?.controller?.scriptURL);
    return;
  }

  setReloads(n + 1);
  log("not isolated — full register pipeline, attempt", n + 1, "/", MAX);

  ensureRootSwActive()
    .then((r) => {
      log("pipeline done", r);
      // Always navigate once SW is active so THIS document loads under COOP/COEP
      hardNavigate("coi-pipeline-done");
    })
    .catch((err) => {
      console.error("[WebDesk COI] pipeline error", err);
      hardNavigate("coi-pipeline-error");
    });
})();
