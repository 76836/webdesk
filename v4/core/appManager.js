class AppManager {
    constructor() {
        this.apps = new Map();
        this.windows = null;
        this.storage = localStorage;
        
        // Load saved apps from storage
        this.loadSavedApps();
    }

    initialize(windowManager) {
        this.windows = windowManager;
        this.restoreApps();
    }

    registerApp(id, config = {}) {
        const isFirefoxApp = (
            String(id).toLowerCase() === 'webapp-firefox' ||
            String(config.title || '').trim().toLowerCase() === 'firefox' ||
            /(?:^|\/)firefox\.html(?:[?#]|$)/i.test(String(config.url || ''))
        );
        const appConfig = isFirefoxApp ? { ...config, WDNative: false } : config;

        if (this.apps.has(id)) {
            const existing = this.apps.get(id);
            if (isFirefoxApp && (existing.WDNative || Object.prototype.hasOwnProperty.call(existing, 'keepAliveOnClose'))) {
                existing.WDNative = false;
                delete existing.keepAliveOnClose;
                this.windows?.registerApp(id, existing);
                this.saveApps();
            }
            return;
        }

        // Default configuration
        const defaultConfig = {
            title: appConfig.title || id,
            url: appConfig.url || 'about:blank',
            iconUrl: appConfig.iconUrl || null,
            pinned: appConfig.pinned || false,
            position: appConfig.position || { x: 50, y: 50 },
            size: appConfig.size || { width: '80vw', height: '70vh' },
            gamesMode: !!appConfig.gamesMode,
            WDNative: !!appConfig.WDNative
        };

        this.apps.set(id, defaultConfig);
        
        if (this.windows) {
            this.windows.registerApp(id, defaultConfig);
        }

        this.saveApps();
    }

    loadSavedApps() {
        try {
            const saved = this.storage.getItem('WebDesk_apps');
            if (saved) {
                const apps = JSON.parse(saved);
                apps.forEach(app => this.registerApp(app.id, app.config));
            }
        } catch (e) {
            console.error('Error loading saved apps:', e);
        }
    }

    saveApps() {
        try {
            const apps = Array.from(this.apps).map(([id, config]) => ({
                id,
                config: {
                    ...config,
                    position: {
                        x: this.windows?.openWindows.get(id)?.element.offsetLeft || config.position.x,
                        y: this.windows?.openWindows.get(id)?.element.offsetTop || config.position.y
                    }
                }
            }));
            this.storage.setItem('WebDesk_apps', JSON.stringify(apps));
        } catch (e) {
            console.error('Error saving apps:', e);
        }
    }

    restoreApps() {
        if (!this.windows) return;
        
        this.apps.forEach((config, id) => {
            this.windows.registerApp(id, config);
        });
    }

    unregisterApp(id) {
        if (!this.apps.has(id) && !this.windows?.appConfigs.has(id)) return;

        if (this.windows?.openWindows.has(id)) {
            this.windows.closeWindow(id);
        }
        const index = this.windows?.pinnedApps.indexOf(id);
        if (index > -1) {
            this.windows.pinnedApps.splice(index, 1);
        }

        this.apps.delete(id);
        this.windows?.appConfigs.delete(id);
        document.querySelector(`.shelf-item[data-app-id="${id}"]`)?.remove();
        this.saveApps();
    }
}

export default AppManager;
