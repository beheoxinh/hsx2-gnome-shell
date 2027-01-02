// In-process unit tests: no Shell, GTK, subprocess, service, or display access.
// Which window the desktop-icons refresh hands the focus to.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const activeWorkspace = {};

function refresh({tabList, desktops = []}) {
    const path = `${GLib.get_current_dir()}/modules/alienware-desktop-enable-gnome@hsx2coder/emulateX11WindowType.js`;
    const [, bytes] = Gio.File.new_for_path(path).load_contents(null);
    const source = new TextDecoder().decode(bytes);
    const activated = [];
    let idle = null;
    const Emulator = new Function('Meta', 'GLib', 'Main', 'global', 'keepVideosUnder',
        `${source.slice(source.indexOf('export class EmulateX11WindowType')).replace('export class', 'class')}\nreturn EmulateX11WindowType;`
    )(
        {is_wayland_compositor: () => true, TabList: {NORMAL_ALL: 0}},
        {idle_add: (priority, callback) => { idle = callback; return 1; }},
        {activateWindow: window => activated.push(window.name)},
        {display: {get_tab_list: () => tabList}, workspace_manager: {get_active_workspace: () => activeWorkspace}},
        () => {});
    const manager = new Emulator();
    manager._windowList = desktops;
    manager._refreshWindows(true);
    idle();
    return activated.join();
}

// `mapped` is Mutter's property: false until the window has been put in the stack.
const app = (name, extra = {}) => ({
    name, minimized: false,
    located_on_workspace: workspace => workspace === activeWorkspace,
    ...extra,
});
const desktop = (name, extra = {}) => app(name, {customJS_ding: {_keepAtBottom: true, refreshState() {}}, ...extra});

export function run({assertEqual}) {
    return [
        ['unit DING refresh passes over a window that is not shown yet', () => {
            assertEqual(refresh({tabList: [app('new', {mapped: false}), app('editor', {mapped: true})]}),
                'editor', 'the next window on screen gets the focus');
        }],
        ['unit DING refresh leaves the focus to a window that is about to appear', () => {
            const below = desktop('desktop', {mapped: true});
            assertEqual(refresh({tabList: [app('new', {mapped: false}), below], desktops: [below]}),
                '', 'neither the unshown window nor the desktop in front of it');
        }],
        // Mutter puts windows that demand attention first, from any workspace
        ['unit DING refresh does not switch to a window of another workspace', () => {
            const elsewhere = extra => app('elsewhere', {located_on_workspace: () => false, ...extra});
            assertEqual(refresh({tabList: [elsewhere(), app('editor')]}),
                'editor', 'the top window of this workspace');
            const below = desktop('desktop');
            assertEqual(refresh({tabList: [elsewhere({mapped: false}), below], desktops: [below]}),
                'desktop', 'nor wait for one that is not shown');
        }],
        ['unit DING refresh passes over a desktop window that is not shown yet', () => {
            const desktops = [desktop('second monitor', {mapped: false}), desktop('first monitor', {mapped: true})];
            assertEqual(refresh({tabList: [], desktops}), 'first monitor', 'only a shown desktop window');
        }],
        ['unit DING refresh falls back to the desktop when no application window is left', () => {
            const below = desktop('desktop');
            assertEqual(refresh({tabList: [app('hidden', {minimized: true}), below], desktops: [below]}),
                'desktop', 'also where Mutter has no mapped property');
        }],
    ];
}
