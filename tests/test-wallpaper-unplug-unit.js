// Unit: the real BackgroundController 'monitors-changed' handler with a stub Shell, no compositor.
// GNOME rebuilds its BackgroundManagers before the handler runs; the actor of a crossfade that
// was still running belongs to none of them and must not outlive the rebuild.
import GLib from 'gi://GLib';

const [, bytes] = GLib.file_get_contents(
    'modules/alienware-desktop-enable-gnome@hsx2coder/background/controller.js');
const source = new TextDecoder().decode(bytes)
    .replace(/^import[\s\S]*?from\s+'[^']+';$/gm, '')
    .replace(/^export /gm, '');

function setup({enabled = true} = {}) {
    const children = [];
    class Actor {
        constructor() {
            this.destroyed = false;
            children.push(this);
        }

        destroy() {
            this.destroyed = true;
            children.splice(children.indexOf(this), 1);
        }
    }
    class BackgroundActor extends Actor {}
    const manager = () => ({backgroundActor: new BackgroundActor(), _newBackgroundActor: null});

    let monitorsChanged = null;
    const layoutManager = {
        _backgroundGroup: {get_children: () => [...children]},
        _bgManagers: [],
    };
    const Controller = new Function(
        'Cogl', 'GDesktopEnums', 'GObject', 'Meta', 'Main', 'LoginManager', 'global',
        `${source}\nreturn BackgroundController;`)(
        {Color: class {}},
        {BackgroundStyle: {}},
        {registerClass: (_info, klass) => klass},
        {Background: class {}, BackgroundActor},
        {layoutManager},
        {getLoginManager: () => null},
        {});

    const controller = {
        _enabled: enabled,
        _sub(obj, signal, handler) {
            if (obj === layoutManager && signal === 'monitors-changed')
                monitorsChanged = handler;
        },
        _refreshFoldersAndSlots() {},
        _armTimer() {},
        _publishStatus() {},
    };
    Controller.prototype._connectSignals.call(controller);

    return {Actor, BackgroundActor, manager, layoutManager, controller, monitorsChanged};
}

export function run({assert}) {
    return [
        ['monitors-changed destroys the fading actor no BackgroundManager holds', () => {
            const t = setup();
            const leftover = new t.BackgroundActor();
            t.layoutManager._bgManagers = [t.manager()];
            t.monitorsChanged();
            assert(leftover.destroyed, 'the leftover of the old crossfade is still in the group');
        }],
        ['monitors-changed keeps held actors and actors that are not wallpapers', () => {
            const t = setup();
            const visualizer = new t.Actor();
            const held = t.manager();
            held._newBackgroundActor = new t.BackgroundActor();
            t.layoutManager._bgManagers = [held, t.manager()];
            t.monitorsChanged();
            assert(!visualizer.destroyed, 'another module\'s actor was destroyed');
            assert(!held.backgroundActor.destroyed, 'a shown wallpaper was destroyed');
            assert(!held._newBackgroundActor.destroyed, 'a loading wallpaper was destroyed');
            assert(!t.layoutManager._bgManagers[1].backgroundActor.destroyed,
                'the second monitor\'s wallpaper was destroyed');
        }],
        ['monitors-changed lets the crossfade it starts itself keep fading', () => {
            const t = setup();
            const held = t.manager();
            const fading = held.backgroundActor;
            t.layoutManager._bgManagers = [held];
            // a loaded background swaps at once: the old actor stays, unheld, to fade out
            t.controller._refreshFoldersAndSlots = () => {
                held.backgroundActor = new t.BackgroundActor();
            };
            t.monitorsChanged();
            assert(!fading.destroyed, 'the crossfade was cut short');
        }],
        ['monitors-changed leaves GNOME\'s actors alone while the feature is off', () => {
            const t = setup({enabled: false});
            const leftover = new t.BackgroundActor();
            t.monitorsChanged();
            assert(!leftover.destroyed, 'a disabled controller touched the group');
        }],
    ];
}
