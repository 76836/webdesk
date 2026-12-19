class UIManager {
    constructor() {
        this.elements = {
            time: document.querySelector('.time'),
            date: document.querySelector('.date'),
            statusArea: document.querySelector('.status-area'),
            quickSettings: document.querySelector('.quick-settings-menu'),
            launcher: document.querySelector('.app-launcher-view'),
            launcherButton: document.querySelector('.app-launcher')
        };

        this.timers = {
            time: null,
            date: null
        };

        this.setupEventListeners();
        this.startTimers();
    }

    updateTime() {
        if (!this.elements.time) return;
        const now = new Date();
        this.elements.time.textContent = now.toLocaleTimeString([], {
            hour: 'numeric',
            minute: '2-digit'
        });
    }

    updateDate() {
        if (!this.elements.date) return;
        const now = new Date();
        this.elements.date.textContent = now.toLocaleDateString([], {
            month: 'short',
            day: 'numeric'
        });
    }

    startTimers() {
        this.updateTime();
        this.updateDate();
        this.timers.time = setInterval(() => this.updateTime(), 60000);
        this.timers.date = setInterval(() => this.updateDate(), 3600000);
    }

    setLauncherVisibility(isOpen) {
        if (!this.elements.launcher) return;
        this.elements.launcher.classList.toggle('hidden', !isOpen);
        const eventName = isOpen ? 'launcheropened' : 'launcherclosed';
        document.dispatchEvent(new CustomEvent(eventName));
    }

    setQuickSettingsVisibility(isOpen) {
        const menu = this.elements.quickSettings;
        if (!menu) return;
        menu.classList.toggle('hidden', !isOpen);
        if (!isOpen) {
            const panel = menu.querySelector('#tailscale-panel');
            if (panel) panel.hidden = true;
            menu.querySelector('#internet-tile')?.setAttribute('aria-expanded', 'false');
        }
    }

    setupEventListeners() {
        const toggleLauncher = () => {
            const isOpen = this.elements.launcher?.classList.contains('hidden');
            this.setLauncherVisibility(Boolean(isOpen));

            if (isOpen && window.updateLauncherIcons) {
                window.updateLauncherIcons();
            }

            const searchInput = this.elements.launcher?.querySelector('input');
            if (isOpen && searchInput) {
                searchInput.focus();
            }
        };
        this.elements.launcherButton?.addEventListener('click', toggleLauncher);
        this.elements.launcherButton?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                toggleLauncher();
            }
        });

        const toggleQuickSettings = () => {
            const isOpening = this.elements.quickSettings?.classList.contains('hidden');
            this.setQuickSettingsVisibility(Boolean(isOpening));
        };
        this.elements.statusArea?.addEventListener('click', toggleQuickSettings);
        this.elements.statusArea?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                toggleQuickSettings();
            }
        });

        document.addEventListener('click', (e) => {
            if (!this.elements.launcher?.classList.contains('hidden') &&
                !this.elements.launcher.contains(e.target) &&
                !this.elements.launcherButton?.contains(e.target)) {
                this.setLauncherVisibility(false);
            }

            if (!this.elements.quickSettings?.classList.contains('hidden') &&
                !this.elements.quickSettings.contains(e.target) &&
                !this.elements.statusArea?.contains(e.target)) {
                this.setQuickSettingsVisibility(false);
            }
        });
    }

    destroy() {
        Object.values(this.timers).forEach(timer => {
            if (timer) clearInterval(timer);
        });
    }
}

class QuickSettings {
    constructor() {
        this.menu = document.querySelector('.quick-settings-menu');
        if (!this.menu) return;

        this.lightModeStatus = this.menu.querySelector('#lightmode-status');
        this.batteryStatus = this.menu.querySelector('#battery-status');
        this.fullscreenTile = this.menu.querySelector('#fullscreen-tile');
        this.fullscreenStatus = this.menu.querySelector('#fs-status');
        this.internetTile = this.menu.querySelector('#internet-tile');
        this.tailscalePanel = this.menu.querySelector('#tailscale-panel');
        this.setTailscalePanelExpanded(false);

        this.setupSliders();
        this.setupTiles();
        this.initLightMode();
        this.updateFullscreenText();
        this.initBatteryStatus();
        this.setupTailscalePanel();
    }

    setupTailscalePanel() {
        if (!this.tailscalePanel || !window.WebDeskTailscale) return;

        this.tailscale = window.WebDeskTailscale;
        this.tailscaleState = this.tailscalePanel.querySelector('#tailscale-state');
        this.tailscaleMessage = this.tailscalePanel.querySelector('#tailscale-message');
        this.tailscaleConnect = this.tailscalePanel.querySelector('#tailscale-connect');
        this.tailscaleRemember = this.tailscalePanel.querySelector('#tailscale-remember');
        this.tailscaleLoginLink = this.tailscalePanel.querySelector('#tailscale-login-link');
        this.tailscalePause = this.tailscalePanel.querySelector('#tailscale-pause');
        this.tailscaleDisconnect = this.tailscalePanel.querySelector('#tailscale-disconnect');
        this.tailscaleExitNode = this.tailscalePanel.querySelector('#tailscale-exit-node');
        this.tailscaleBusy = false;
        this.tailscaleActionError = '';

        this.tailscaleConnect?.addEventListener('click', async () => {
            this.tailscaleActionError = '';
            this.tailscaleBusy = true;
            this.renderTailscaleStatus(this.tailscale.status());
            try {
                if (this.tailscale.status().remembered) await this.tailscale.restore();
                else await this.tailscale.connect();
            } catch (error) {
                this.tailscaleActionError = error?.message || 'Could not start Tailscale.';
            } finally {
                this.tailscaleBusy = false;
                this.renderTailscaleStatus(this.tailscale.status());
            }
        });

        this.tailscaleRemember?.addEventListener('click', async () => {
            this.tailscaleActionError = '';
            this.tailscaleBusy = true;
            this.renderTailscaleStatus(this.tailscale.status());
            try {
                await this.tailscale.connect({ remember: true });
            } catch (error) {
                this.tailscaleActionError = error?.message || 'Could not save this Tailscale login.';
            } finally {
                this.tailscaleBusy = false;
                this.renderTailscaleStatus(this.tailscale.status());
            }
        });

        this.tailscalePause?.addEventListener('click', async () => {
            this.tailscaleActionError = '';
            this.tailscaleBusy = true;
            this.renderTailscaleStatus(this.tailscale.status());
            try {
                await this.tailscale.pause();
            } catch (error) {
                this.tailscaleActionError = error?.message || 'Could not pause Tailscale.';
            } finally {
                this.tailscaleBusy = false;
                this.renderTailscaleStatus(this.tailscale.status());
            }
        });

        this.tailscaleDisconnect?.addEventListener('click', async () => {
            this.tailscaleActionError = '';
            this.tailscaleBusy = true;
            this.renderTailscaleStatus(this.tailscale.status());
            try {
                await this.tailscale.forgetLogin();
            } catch (error) {
                this.tailscaleActionError = error?.message || 'Could not forget the Tailscale login.';
            } finally {
                this.tailscaleBusy = false;
                this.renderTailscaleStatus(this.tailscale.status());
            }
        });

        this.tailscaleExitNode?.addEventListener('change', async (event) => {
            const value = event.target.value;
            this.tailscaleActionError = '';
            this.tailscaleBusy = true;
            this.renderTailscaleStatus(this.tailscale.status());
            try {
                await this.tailscale.setExitNode(value);
            } catch (error) {
                this.tailscaleActionError = error?.message || 'Could not set the exit node.';
            } finally {
                this.tailscaleBusy = false;
                this.renderTailscaleStatus(this.tailscale.status());
            }
        });

        this.tailscaleUnsubscribe = this.tailscale.onChange((status) => {
            this.renderTailscaleStatus(status);
        });
        this.renderTailscaleStatus(this.tailscale.status());
    }

    renderTailscaleStatus(status) {
        if (!status || !this.tailscaleState) return;
        const state = status.state || 'idle';
        const exits = Array.isArray(status.exits) ? status.exits : [];
        const selected = status.selectedExit || '';
        const selectedExit = exits.find((exit) =>
            exit && (exit.address === selected || exit.name === selected)
        );
        const selectedOnline = Boolean(selectedExit && selectedExit.online === true);
        const routingReady = state === 'Running' && Boolean(selected) && selectedOnline && !status.error && !this.tailscaleActionError;
        const labels = {
            idle: 'Not linked',
            loading: 'Starting…',
            NeedsLogin: 'Sign-in needed',
            Starting: 'Connecting…',
            Running: 'Connected',
            paused: 'Paused',
            error: 'Unavailable'
        };
        this.tailscaleState.textContent = routingReady ? 'Exit node selected' : (labels[state] || 'Tailscale status');
        this.tailscalePanel.dataset.state = state;
        this.tailscalePanel.dataset.routingReady = routingReady ? 'true' : 'false';

        let message = 'Link for this session, or choose “Link & remember” to save this browser’s Tailscale device identity.';
        if (state === 'loading') message = 'Starting Tailscale…';
        else if (state === 'NeedsLogin') message = 'Sign in to Tailscale to link this device.';
        else if (state === 'Starting') message = 'Connecting to Tailscale…';
        else if (state === 'error') message = 'Tailscale could not be started.';
        else if (state === 'paused') message = 'Tailscale is paused. The saved device identity is still on this browser; resume to reconnect.';
        else if (status.remembered && state === 'Running') message = 'This browser’s Tailscale identity is saved. WebDesk apps using the network bridge can route through Tailscale.';
        else if (state === 'Running' && routingReady) message = `WebDesk apps using the network bridge can route through ${selectedExit.name || selectedExit.address}. Tailscale stays active when an app closes.`;
        else if (state === 'Running' && selected && !selectedOnline) message = 'The selected exit node is unavailable; the WebDesk network bridge is not ready.';
        else if (state === 'Running' && exits.length === 0) message = 'Tailscale is connected, but no exit nodes are available for the WebDesk network bridge.';
        else if (state === 'Running') message = 'Tailscale is connected. Choose an exit node for apps using the WebDesk network bridge.';
        if (status.remembered && status.storageProtected === false) message = 'Saved in browser storage, but the browser did not protect it from automatic eviction. It may be cleared when storage is low.';

        const errorText = status.error || this.tailscaleActionError;
        if (errorText) message = String(errorText);
        this.tailscaleMessage.textContent = message;

        const loginUrl = typeof status.loginUrl === 'string' ? status.loginUrl : '';
        this.tailscaleLoginLink.hidden = !loginUrl;
        if (loginUrl) this.tailscaleLoginLink.href = loginUrl;

        const canStart = state === 'idle' || state === 'error' || state === 'paused';
        this.tailscaleConnect.hidden = !canStart || (status.remembered && state === 'idle');
        this.tailscaleConnect.disabled = this.tailscaleBusy;
        this.tailscaleConnect.textContent = status.remembered ? (state === 'paused' ? 'Resume Tailscale' : 'Retry Tailscale') : (state === 'error' ? 'Retry Tailscale' : 'Link Tailscale');
        if (this.tailscaleRemember) {
            this.tailscaleRemember.hidden = !canStart || status.remembered || status.canRemember === false;
            this.tailscaleRemember.disabled = this.tailscaleBusy;
        }
        if (this.tailscalePause) {
            this.tailscalePause.hidden = !status.remembered || ['idle', 'error', 'paused', 'loading'].includes(state);
            this.tailscalePause.disabled = this.tailscaleBusy;
        }
        this.tailscaleDisconnect.hidden = state === 'idle' && !status.remembered;
        this.tailscaleDisconnect.disabled = this.tailscaleBusy;

        this.tailscaleExitNode.replaceChildren();
        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = exits.length ? 'No exit node' : 'No exit nodes available';
        this.tailscaleExitNode.append(placeholder);
        exits.forEach((exit) => {
            if (!exit || (!exit.name && !exit.address)) return;
            const option = document.createElement('option');
            option.value = exit.address || exit.name;
            option.textContent = `${exit.name || exit.address}${exit.online === true ? '' : ' (offline)'}`;
            option.disabled = exit.online !== true;
            this.tailscaleExitNode.append(option);
        });
        this.tailscaleExitNode.value = selectedExit ? (selectedExit.address || selectedExit.name) : '';
        this.tailscaleExitNode.disabled = state !== 'Running' || this.tailscaleBusy || !exits.some((exit) => exit && exit.online === true);
    }

    setupSliders() {
        const brightnessSlider = this.menu.querySelector('.brightness-slider input');
        if (brightnessSlider) {
            brightnessSlider.addEventListener('input', (e) => {
                console.log('Brightness:', e.target.value);
            });
        }
    }

    setupTiles() {
        this.internetTile?.addEventListener('click', () => {
            this.setTailscalePanelExpanded(this.tailscalePanel?.hidden === true);
        });

        if (this.fullscreenTile) {
            this.fullscreenTile.addEventListener('click', async () => {
                try {
                    if (!document.fullscreenElement) {
                        await document.documentElement.requestFullscreen();
                    } else {
                        await document.exitFullscreen();
                    }
                } catch (error) {
                    console.error('Fullscreen toggle failed:', error);
                }
                this.updateFullscreenText();
            });
        }

        document.addEventListener('fullscreenchange', () => this.updateFullscreenText());

        const lightModeTile = this.menu.querySelector('.lightmode-tile');
        if (lightModeTile) {
            lightModeTile.addEventListener('click', () => {
                const lightModeEnabled = document.body.classList.toggle('light-mode');
                localStorage.setItem('WebDesk_lightMode', lightModeEnabled ? 'on' : 'off');
                this.updateLightModeText(lightModeEnabled);
            });
        }
    }

    setTailscalePanelExpanded(isExpanded) {
        if (!this.tailscalePanel || !this.internetTile) return;
        this.tailscalePanel.hidden = !isExpanded;
        this.internetTile.setAttribute('aria-expanded', String(isExpanded));
    }

    initLightMode() {
        const enabled = localStorage.getItem('WebDesk_lightMode') === 'on';
        document.body.classList.toggle('light-mode', enabled);
        this.updateLightModeText(enabled);
    }

    updateLightModeText(enabled) {
        if (this.lightModeStatus) {
            this.lightModeStatus.textContent = enabled ? 'On' : 'Off';
        }
    }


    updateFullscreenText() {
        if (this.fullscreenStatus) {
            this.fullscreenStatus.textContent = document.fullscreenElement ? 'On' : 'Off';
        }
    }

    initBatteryStatus() {
        if (!this.batteryStatus) return;

        const fallback = () => {
            this.batteryStatus.textContent = 'Battery: 100% (estimated)';
        };

        if (!navigator.getBattery) {
            fallback();
            return;
        }

        navigator.getBattery().then((battery) => {
            const update = () => {
                const percent = Math.round((battery.level || 1) * 100);
                const charging = battery.charging ? ' • Charging' : '';
                this.batteryStatus.textContent = `Battery: ${percent}%${charging}`;
            };

            update();
            battery.addEventListener('levelchange', update);
            battery.addEventListener('chargingchange', update);
        }).catch(fallback);
    }
}

export { UIManager, QuickSettings };
