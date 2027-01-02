// Unit: no widget of the suite is left without a parent when the shell exits
// (the last garbage collection frees those, when no JS can run any more).
// Runs the real code with in-process fakes.
import GLib from 'gi://GLib';

const DTP = 'modules/alienware-dash-to-panel@hsx2coder/extension.js';
const SYSMON = 'modules/alienware-topbar@hsx2coder/subsystems/system-monitor/extension.js';

function read(path) {
    const [, bytes] = GLib.file_get_contents(path);
    return new TextDecoder().decode(bytes);
}

function load(path, deps, symbol) {
    const code = read(path).replace(/^import [\s\S]*?from\s+'.*';?$/gm, '').replace(/^export (default )?/gm, '');
    return new Function(...Object.keys(deps), `${code}\nreturn ${symbol};`)(...Object.values(deps));
}

/** An actor that counts its destroy() calls. */
class Actor {
    destroyed = 0;
    handlers = [];
    connect(name, fn) { this.handlers.push({name, fn}); return this.handlers.length; }
    emit(name) { this.handlers.filter(h => h.name === name).forEach(h => h.fn(this)); }
    destroy() { this.destroyed++; this.emit('destroy'); }
}

/** As PanelMenu.Button: the button always has its own container as parent. */
class Button extends Actor {
    container = new Actor();
    get_parent() { return this.container; }
}

function dashToPanel() {
    const uiGroup = new Actor();
    const Main = {layoutManager: {uiGroup}, sessionMode: {hasOverview: true}};
    const [Extension, pool] = load(DTP, {Main, Extension: class {}}, '[DashToPanelExtension, () => PERSISTENTSTORAGE]');
    return {Extension, pool, uiGroup};
}

/** disable() of the System Monitor; `placed`: the tray is in the panel. */
function systemMonitor({placed}) {
    const src = read(SYSMON);
    const start = src.indexOf('\n    disable() {\n        this._disposed = true;');
    const body = src.slice(start, src.indexOf('\n    }\n}\n', start) + 7);
    const tray = new Button(), icon = new Actor();
    const skipped = [];
    const element = () => ({destroy(skipActor) { skipped.push(skipActor); }});
    const items = new Map(placed ? [['system-monitor', tray]] : []);
    const PanelHost = {
        getStatusItem: role => items.get(role),
        removeStatusItem(role) { items.get(role)?.destroy(); items.delete(role); },
    };
    const Monitor = new Function('GLib', 'PanelHost', 'DateMenuVisibility', 'sm_log', `return class {${body}};`)(
        GLib, PanelHost, {setOccupied() {}}, () => {});
    const monitor = new Monitor();
    monitor.__sm = {tray, icon: {actor: icon}, pie: element(), bar: element(), elts: [element(), element()]};
    monitor.disable();
    return {tray, icon, elements: skipped.slice(0, 2)};
}

export function run({assertEqual}) {
    return [
        ['unit: parked panel menus are destroyed once when the shell exits', () => {
            const {Extension, pool, uiGroup} = dashToPanel();
            new Extension({});
            const first = pool();
            new Extension({});
            assertEqual(pool() === first, true, 'the pool lives across enables');
            assertEqual(uiGroup.handlers.length, 1, 'connected once, not on every unlock');
            const menus = [new Button(), new Button(), new Button()];
            first.dateMenu = [menus[0], menus[1]];
            first.quickSettings = [menus[2]];
            first.activities = [];
            assertEqual(menus.map(m => m.container.destroyed).join(), '0,0,0', 'parked menus stay while the shell runs');
            uiGroup.emit('destroy');
            assertEqual(menus.map(m => m.container.destroyed).join(), '1,1,1', 'destroyed at exit');
            assertEqual(first.dateMenu.length + first.quickSettings.length, 0, 'nothing handed out afterwards');
        }],
        ['unit: System Monitor disabled during its build destroys tray, icon and elements', () => {
            const {tray, icon, elements} = systemMonitor({placed: false});
            assertEqual(tray.destroyed, 1, 'tray');
            assertEqual(icon.destroyed, 1, 'icon');
            assertEqual(elements.join(), 'false,false', 'elements destroy their own actor');
        }],
        ['unit: System Monitor in the panel goes once, with its tray', () => {
            const {tray, icon, elements} = systemMonitor({placed: true});
            assertEqual(tray.destroyed, 1, 'tray');
            assertEqual(icon.destroyed, 0, 'icon goes with the tray');
            assertEqual(elements.join(), 'true,true', 'elements leave their actor to the tray');
        }],
        ['unit: no notification banner is built once the shell exits', () => {
            const uiGroup = new Actor(), display = new Actor();
            let banners = 0;
            class MessageTray { _showNotification() { banners++; } }
            const messageTray = new MessageTray();
            const closing = load('lib/shellClosing.js',
                {Main: {layoutManager: {uiGroup}, messageTray}, global: {display}}, 'isShellClosing');
            messageTray._showNotification();
            assertEqual(banners, 1, 'banners while the shell runs');
            uiGroup.emit('destroy');
            messageTray._showNotification();
            assertEqual(banners, 1, 'none after the teardown began');
            assertEqual(closing(), true, 'closing');
        }],
    ];
}
