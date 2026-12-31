import {controlsState} from './controls.js';

function modeFromTopology(manager) {
    const logicals = manager.get_logical_monitors?.();
    if (!logicals?.length)
        return null;
    const groups = logicals.map(logical => logical.get_monitors());
    if (groups.some(group => group.length === 0))
        return null;
    const monitors = groups.flat();
    if (manager.has_builtin_panel) {
        if (monitors.every(monitor => monitor.is_builtin()))
            return 'builtin';
        if (monitors.every(monitor => !monitor.is_builtin()))
            return 'external';
    }
    if (groups.length === 1 && monitors.length > 1)
        return 'mirror';
    if (groups.length > 1 && groups.every(group => group.length === 1))
        return 'extend';
    return null;
}

// Native mode IDs label the actual state; the injected switcher owns planning
// and DisplayConfig confirmation instead of Super+P's automatic layout policy.
export function displayState(manager, types) {
    const modes = [
        {id: 'mirror', type: types.ALL_MIRROR, title: 'Mirror',
            icon: 'shell-display-mirror-symbolic'},
        {id: 'extend', type: types.ALL_LINEAR, title: 'Extend',
            icon: 'shell-display-extend-all-symbolic'},
    ];
    if (manager.has_builtin_panel) {
        modes.push(
            {id: 'external', type: types.EXTERNAL, title: 'External Only',
                icon: 'shell-display-external-only-symbolic'},
            {id: 'builtin', type: types.BUILTIN, title: 'Built-in Only',
                icon: 'shell-display-built-in-only-symbolic'});
    }
    const currentType = manager.get_switch_config();
    // Restored/custom arrangements can report UNKNOWN even for a normal
    // extended desktop. Classify actual active outputs, not the last click.
    let current = modes.find(mode => mode.type === currentType) ?? null;
    if (!current) {
        const id = modeFromTopology(manager);
        current = modes.find(mode => mode.id === id) ?? null;
    }
    return {
        modes,
        current,
        available: manager.can_switch_config(),
    };
}

export class DisplayController {
    #settings;
    #manager;
    #types;
    #ui;
    #settingsId = 0;
    #monitorId = 0;
    #view = null;
    #switcher;
    #request = null;
    #generation = 0;
    #connectors = '';

    constructor(settings, manager, types, ui, switcher) {
        this.#settings = settings;
        this.#manager = manager;
        this.#types = types;
        this.#ui = ui;
        this.#switcher = switcher;
    }

    start() {
        if (this.#settingsId)
            return;
        this.#settingsId = this.#settings.connect('changed::quick-settings-displays',
            () => this.#sync());
        this.#monitorId = this.#manager.connect('monitors-changed', () => {
            const connectors = this.#manager.get_monitors?.().map(m => m.get_connector()).sort().join('|') ?? '';
            if (connectors !== this.#connectors) {
                this.#connectors = connectors;
                this.#switcher.cancel();
                this.#request = null;
            }
            this.refresh();
            this.#rememberLayout();
            this.#reconcile();
        });
        this.#connectors = this.#manager.get_monitors?.().map(m => m.get_connector()).sort().join('|') ?? '';
        this.#sync();
        this.#reconcile();
    }

    stop() {
        if (this.#monitorId)
            this.#manager.disconnect(this.#monitorId);
        this.#monitorId = 0;
        if (this.#settingsId)
            this.#settings.disconnect(this.#settingsId);
        this.#settingsId = 0;
        this.#destroyView();
    }

    #sync() {
        if (!this.#settings.get_boolean('quick-settings-displays')) {
            this.#destroyView();
            this.#reconcile();
            return;
        }
        if (!this.#view) {
            const generation = this.#generation;
            this.#view = this.#ui.createView(id => {
                if (generation === this.#generation)
                    return this.select(id);
                return undefined;
            });
            this.#rememberLayout();
        }
        this.refresh();
    }

    #rememberLayout() {
        if (this.#request)
            return;
        const generation = this.#generation;
        this.#switcher.rememberLayout().catch(e => {
            if (this.#view && generation === this.#generation)
                this.#ui.notifyError(e);
        });
    }

    #reconcile() {
        if (!this.#settingsId || this.#request)
            return;
        const generation = this.#generation;
        this.#switcher.reconcile().catch(e => {
            if (this.#settingsId && generation === this.#generation)
                this.#ui.notifyError(e);
        });
    }

    #destroyView() {
        this.#generation++;
        this.#switcher.cancel();
        this.#request = null;
        this.#view?.destroy();
        this.#view = null;
    }

    #state() {
        const native = displayState(this.#manager, this.#types);
        return this.#manager.get_monitors ? controlsState(this.#manager, native) : native;
    }

    refresh() {
        if (this.#view) {
            const state = this.#state();
            this.#view.setState({...state, busy: this.#request !== null,
                available: state.available && this.#request === null});
        }
    }

    async select(id) {
        if (!this.#view || !this.#settingsId || this.#request)
            return;
        // Re-read capabilities: a connector can disappear while the menu is open.
        const state = this.#state();
        if (typeof id === 'object' && id !== null) {
            const output = state.displays?.find(d => d.connector === id.connector);
            if (!state.available || !output?.sensitive || typeof id.enabled !== 'boolean' || output.enabled === id.enabled) {
                this.refresh();
                return;
            }
        } else {
            const mode = state.modes.find(candidate => candidate.id === id);
            if (!state.available || state.modeAvailable === false || !mode || mode === state.current)
                return;
        }
        const request = {};
        this.#request = request;
        this.refresh();
        try {
            await this.#switcher.select(id);
            if (this.#request === request)
                this.#ui.closeMenu();
        } catch (e) {
            if (this.#request === request)
                this.#ui.notifyError(e);
        } finally {
            if (this.#request === request) {
                this.#request = null;
                // No optimistic check: monitors-changed reports actual state.
                this.refresh();
            }
        }
    }
}
