// Unit tests only: a stock Wired tile is replaced by an in-process fake.
import {keepWiredVisible} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/panel-menus/wired-visibility.js';

class WiredTile {
    constructor() {
        this._client = null;
        this._itemBinding = {source: null};
        this.visible = false;
        this.checked = false;
        this.nativeCalls = 0;
        this.activations = 0;
        this.opens = 0;
        this.menu = {open: () => this.opens++};
    }

    _sync() {
        this.nativeCalls++;
        const source = this._itemBinding.source;
        this.visible = !!this._client?.networking_enabled && source !== null;
        this.checked = !!source?.active;
        if (source) {
            this.title = source.title;
            this.subtitle = source.subtitle;
            this.icon_name = source.icon;
        }
        return 'native-result';
    }

    activate() {
        this.activations++;
        return 'native-activation';
    }
}

export function run({assertEqual}) {
    return [
        ['unit: Wired stays visible with no cable and keeps an honest disconnected state', () => {
            const tile = new WiredTile();
            tile._client = {networking_enabled: true};
            const restore = keepWiredVisible(tile);
            assertEqual(tile.visible, true);
            assertEqual(tile.checked, false);
            assertEqual(tile.title, 'Wired');
            assertEqual(tile.subtitle, 'Disconnected');
            assertEqual(tile.icon_name, 'network-wired-disconnected-symbolic');
            assertEqual(tile._sync(), 'native-result');
            assertEqual(tile.visible, true);
            restore();
        }],
        ['unit: loading or absent NetworkManager still has a settings-accessible tile', () => {
            const tile = new WiredTile();
            const restore = keepWiredVisible(tile);
            assertEqual(tile.visible, true);
            assertEqual(tile.subtitle, 'Unavailable');
            tile.activate();
            assertEqual(tile.opens, 1);
            assertEqual(tile.activations, 0);
            restore();
        }],
        ['unit: global networking off is shown, never enabled by the visibility option', () => {
            const tile = new WiredTile();
            tile._client = {networking_enabled: false};
            const restore = keepWiredVisible(tile);
            assertEqual(tile.visible, true);
            assertEqual(tile.checked, false);
            assertEqual(tile.subtitle, 'Networking Disabled');
            assertEqual(tile._client.networking_enabled, false);
            restore();
        }],
        ['unit: connected Wired preserves all native labels, state and click behavior', () => {
            const tile = new WiredTile();
            tile._client = {networking_enabled: true};
            tile._itemBinding.source = {active: true, title: 'Ethernet', subtitle: 'Office', icon: 'network-wired-symbolic'};
            const restore = keepWiredVisible(tile);
            assertEqual(tile.title, 'Ethernet');
            assertEqual(tile.subtitle, 'Office');
            assertEqual(tile.icon_name, 'network-wired-symbolic');
            assertEqual(tile.checked, true);
            assertEqual(tile.activate(), 'native-activation');
            assertEqual(tile.activations, 1);
            assertEqual(tile.opens, 0);
            restore();
        }],
        ['unit: cable plug/unplug updates native state without hiding the tile', () => {
            const tile = new WiredTile();
            tile._client = {networking_enabled: true};
            const restore = keepWiredVisible(tile);
            tile._itemBinding.source = {active: true, title: 'Wired', subtitle: 'LAN', icon: 'network-wired-symbolic'};
            tile._sync();
            assertEqual(tile.checked, true);
            tile._itemBinding.source = null;
            tile._sync();
            assertEqual(tile.visible, true);
            assertEqual(tile.checked, false);
            assertEqual(tile.subtitle, 'Disconnected');
            tile.activate();
            assertEqual(tile.opens, 1);
            restore();
        }],
        ['unit: disabling restores inherited native methods and current visibility', () => {
            const tile = new WiredTile();
            const sync = tile._sync;
            const activate = tile.activate;
            const restore = keepWiredVisible(tile);
            restore();
            assertEqual(tile._sync, sync);
            assertEqual(tile.activate, activate);
            assertEqual(Object.hasOwn(tile, '_sync'), false);
            assertEqual(Object.hasOwn(tile, 'activate'), false);
            assertEqual(tile.visible, false);
            const calls = tile.nativeCalls;
            restore();
            assertEqual(tile.nativeCalls, calls);
        }],
        ['unit: disabling does not hide a genuinely connected native tile', () => {
            const tile = new WiredTile();
            tile._client = {networking_enabled: true};
            tile._itemBinding.source = {active: true, title: 'Wired', subtitle: 'LAN', icon: 'connected'};
            keepWiredVisible(tile)();
            assertEqual(tile.visible, true);
            assertEqual(tile.checked, true);
        }],
        ['unit: teardown restores existing own-method descriptors', () => {
            const tile = new WiredTile();
            const ownSync = function () { this.visible = false; };
            Object.defineProperty(tile, '_sync', {value: ownSync, configurable: true, writable: true, enumerable: false});
            const before = Object.getOwnPropertyDescriptor(tile, '_sync');
            keepWiredVisible(tile)();
            const after = Object.getOwnPropertyDescriptor(tile, '_sync');
            assertEqual(after.value, before.value);
            assertEqual(after.enumerable, false);
        }],
        ['unit: cleanup leaves a later wrapper intact and makes captured hooks inert', () => {
            const tile = new WiredTile();
            const restore = keepWiredVisible(tile);
            const capturedSync = tile._sync;
            const capturedActivate = tile.activate;
            const laterSync = function () { return capturedSync.call(this); };
            const laterActivate = function () { return capturedActivate.call(this); };
            tile._sync = laterSync;
            tile.activate = laterActivate;
            restore();
            assertEqual(tile._sync, laterSync);
            assertEqual(tile.activate, laterActivate);
            assertEqual(tile.visible, false);
            tile.activate();
            assertEqual(tile.activations, 1);
            assertEqual(tile.opens, 0);
        }],
        ['unit: a failing initial native sync leaves no partial overrides behind', () => {
            const tile = new WiredTile();
            const brokenSync = () => { throw new Error('Native sync failed'); };
            tile._sync = brokenSync;
            const activate = tile.activate;
            let error;
            try {
                keepWiredVisible(tile);
            } catch (e) {
                error = e;
            }
            assertEqual(error?.message, 'Native sync failed');
            assertEqual(tile._sync, brokenSync);
            assertEqual(tile.activate, activate);
            assertEqual(Object.hasOwn(tile, 'activate'), false);
        }],
        ['unit: absent or unsupported Wired tile is a safe no-op', () => {
            keepWiredVisible(null)();
            const unsupported = {};
            const restore = keepWiredVisible(unsupported);
            restore();
            assertEqual(Object.hasOwn(unsupported, '_sync'), false);
            assertEqual(Object.hasOwn(unsupported, 'activate'), false);
        }],
    ];
}
