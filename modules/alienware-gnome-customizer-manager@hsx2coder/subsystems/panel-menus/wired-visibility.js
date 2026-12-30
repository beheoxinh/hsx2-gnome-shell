// Only the presentation of the existing GNOME tile changes. Device filtering,
// carrier state, connection activation and NetworkManager permissions stay native.
export function keepWiredVisible(tile) {
    if (!tile || typeof tile._sync !== 'function' || typeof tile.activate !== 'function')
        return () => {};

    const sync = tile._sync;
    const activate = tile.activate;
    const descriptors = new Map(['_sync', 'activate'].map(name =>
        [name, Object.getOwnPropertyDescriptor(tile, name)]));
    let enabled = true;

    function syncVisible(...args) {
        const result = sync.apply(this, args);
        if (enabled) {
            // With no carrier GNOME may remove every device item, so there is
            // no binding source to supply the tile's title or disconnected icon.
            if (!this._itemBinding?.source) {
                this.title = 'Wired';
                this.subtitle = !this._client ? 'Unavailable'
                    : this._client.networking_enabled ? 'Disconnected' : 'Networking Disabled';
                this.icon_name = 'network-wired-disconnected-symbolic';
                this.checked = false;
            }
            this.visible = true;
        }
        return result;
    }

    function activateVisible(...args) {
        if (enabled && !this._itemBinding?.source) {
            // An empty native tile has no connection to activate. Let its
            // existing Wired Settings action remain reachable instead.
            this.menu.open();
            return undefined;
        }
        return activate.apply(this, args);
    }

    function restore() {
        enabled = false;
        for (const [name, wrapper] of [['_sync', syncVisible], ['activate', activateVisible]]) {
            // A later extension may have wrapped our hook. Do not erase it;
            // the captured wrapper now delegates to the original unmodified.
            if (tile[name] !== wrapper)
                continue;
            const descriptor = descriptors.get(name);
            if (descriptor)
                Object.defineProperty(tile, name, descriptor);
            else
                delete tile[name];
        }
    }

    tile._sync = syncVisible;
    tile.activate = activateVisible;
    try {
        tile._sync();
    } catch (e) {
        restore();
        throw e;
    }

    return () => {
        if (!enabled)
            return;
        restore();
        tile._sync();
    };
}
