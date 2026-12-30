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

// The native Super+P operations let Mutter choose compatible modes/scales;
// manually constructing a DisplayConfig layout would duplicate that policy.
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

    constructor(settings, manager, types, ui) {
        this.#settings = settings;
        this.#manager = manager;
        this.#types = types;
        this.#ui = ui;
    }

    start() {
        if (this.#settingsId)
            return;
        this.#settingsId = this.#settings.connect('changed::quick-settings-displays',
            () => this.#sync());
        this.#sync();
    }

    stop() {
        if (this.#settingsId)
            this.#settings.disconnect(this.#settingsId);
        this.#settingsId = 0;
        this.#destroyView();
    }

    #sync() {
        if (!this.#settings.get_boolean('quick-settings-displays')) {
            this.#destroyView();
            return;
        }
        if (!this.#view) {
            this.#view = this.#ui.createView(id => this.select(id));
            this.#monitorId = this.#manager.connect('monitors-changed', () => this.refresh());
        }
        this.refresh();
    }

    #destroyView() {
        if (this.#monitorId)
            this.#manager.disconnect(this.#monitorId);
        this.#monitorId = 0;
        this.#view?.destroy();
        this.#view = null;
    }

    refresh() {
        if (this.#view)
            this.#view.setState(displayState(this.#manager, this.#types));
    }

    select(id) {
        if (!this.#view || !this.#settingsId)
            return;
        // Re-read capabilities: a connector can disappear while the menu is open.
        const state = displayState(this.#manager, this.#types);
        const mode = state.modes.find(candidate => candidate.id === id);
        if (!state.available || !mode || mode === state.current)
            return;
        try {
            this.#manager.switch_config(mode.type);
            this.#ui.closeMenu();
        } catch (e) {
            this.#ui.notifyError(e);
        }
        // Do not optimistically check the requested mode. The native switch is
        // asynchronous and monitors-changed will report what was actually applied.
        this.refresh();
    }
}
