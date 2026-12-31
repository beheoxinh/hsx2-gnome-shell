// Unit tests only: execute the Shell adapter against in-process widget fakes.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {displayState} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/displays/controller.js';

const PATH = 'modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/displays/indicator.js';

class Actor {
    constructor(params = {}) {
        Object.assign(this, params);
        this.signals = new Map();
        this.destroyed = false;
        this.styleClasses = new Set();
    }

    connect(signal, callback) { this.signals.set(signal, callback); }
    emit(signal, ...args) { this.signals.get(signal)?.(this, ...args); }
    destroy() {
        this.emit('destroy');
        this.destroyed = true;
    }
    setOrnament(value) { this.ornament = value; }
    setSensitive(value) { this.sensitive = value; }
    add_style_class_name(name) { this.styleClasses.add(name); }
    remove_style_class_name(name) { this.styleClasses.delete(name); }
}

class Menu {
    constructor() {
        this.items = [];
        this.opens = 0;
    }

    addMenuItem(item) { this.items.push(item); }
    removeAll() { this.items = []; }
    setHeader(...args) { this.header = args; }
    open() { this.opens++; }
    addSettingsAction(title, desktopFile) {
        const item = new Actor({title, desktopFile, sensitive: true});
        this.items.push(item);
        return item;
    }
    destroy() { this.destroyed = true; }
}

function fixture() {
    const [, bytes] = Gio.File.new_for_path(`${GLib.get_current_dir()}/${PATH}`).load_contents(null);
    const source = new TextDecoder().decode(bytes)
        .replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
    const indicators = [];
    const main = {panel: {statusArea: {quickSettings: {
        addExternalIndicator: indicator => indicators.push(indicator),
    }}}};
    const popup = {
        PopupMenuSection: Menu,
        PopupSeparatorMenuItem: Actor,
        PopupMenuItem: class extends Actor {
            constructor(title) { super({title}); }
        },
        PopupSwitchMenuItem: class extends Actor {
            constructor(title, state) { super({title, state}); this.label={text:title}; }
            setToggleState(value) { if(this.state!==value){this.state=value;this.emit('toggled',value);} }
        },
        Ornament: {CHECK: 'check', NONE: 'none'},
    };
    const api = new Function('GObject', 'Meta', 'Main', 'PopupMenu', 'QuickMenuToggle',
        'SystemIndicator', 'DisplayController', `${source}\nreturn {createDisplayView};`)(
        {registerClass: type => type}, {}, main, popup,
        class extends Actor {
            constructor(params) { super(params); this.menu = new Menu(); }
        },
        class extends Actor {
            constructor() { super(); this.quickSettingsItems = []; }
        },
        class {});
    const selected = [];
    const view = api.createDisplayView(id => selected.push(id));
    const indicator = indicators[0];
    return {view, indicator, tile: indicator.quickSettingsItems[0], selected};
}

const modes = [
    {id: 'mirror', title: 'Mirror', icon: 'mirror-icon'},
    {id: 'extend', title: 'Extend', icon: 'extend-icon'},
];
const state = {modes, current: modes[1], available: true};

export function run({assert, assertEqual}) {
    return [
        ['unit: display tile and arrow open a chooser, never cycle display modes', () => {
            const f = fixture();
            f.view.setState(state);
            assertEqual(f.tile.title, 'Displays');
            assertEqual(f.tile.toggleMode, false);
            f.tile.emit('clicked');
            assertEqual(f.tile.menu.opens, 1);
            assertEqual(f.selected.length, 0);
            const section = f.tile.menu.items[0];
            assertEqual(section.items.map(i => i.title).join(','), 'Mirror,Extend');
            section.items[0].emit('activate');
            assertEqual(f.selected.join(','), 'mirror');
        }],
        ['unit: current mode paints the subtitle, icon and menu check mark', () => {
            const f = fixture();
            f.view.setState(state);
            assertEqual(f.tile.subtitle, 'Extend');
            assertEqual(f.tile.icon_name, 'extend-icon');
            assertEqual(f.tile.checked, true);
            assertEqual(f.tile.menu.items[0].items[0].ornament, 'none');
            assertEqual(f.tile.menu.items[0].items[1].ornament, 'check');
            f.view.setState({...state, current: modes[0]});
            assertEqual(f.tile.subtitle, 'Mirror');
            assertEqual(f.tile.menu.items[0].items[0].ornament, 'check');
        }],
        ['unit: UNKNOWN plus real Extend topology paints Extend and exactly one selected row', () => {
            const f = fixture();
            const physical = builtin => ({is_builtin: () => builtin});
            const manager = {
                has_builtin_panel: true,
                get_switch_config: () => 4,
                can_switch_config: () => true,
                get_logical_monitors: () => [true, false].map(builtin => ({
                    get_monitors: () => [physical(builtin)],
                })),
            };
            f.view.setState(displayState(manager,
                {ALL_MIRROR: 0, ALL_LINEAR: 1, EXTERNAL: 2, BUILTIN: 3, UNKNOWN: 4}));
            assertEqual(f.tile.subtitle, 'Extend');
            const rows = f.tile.menu.items[0].items;
            assertEqual(rows.filter(row => row.ornament === 'check').length, 1);
            assertEqual(rows.find(row => row.ornament === 'check').title, 'Extend');
            assert(rows.find(row => row.title === 'Extend').styleClasses.has('hsx2-display-mode-current'));
            assert(rows.filter(row => row.title !== 'Extend')
                .every(row => !row.styleClasses.has('hsx2-display-mode-current')));
        }],
        ['unit: built-in and external-only modes retain their labels when switching is unavailable', () => {
            const f = fixture();
            for (const title of ['Built-in Only', 'External Only']) {
                const current = {id: 'single', title, icon: 'single-icon'};
                f.view.setState({modes: [current], current, available: false});
                assertEqual(f.tile.subtitle, title);
                assertEqual(f.tile.menu.items[0].items[0].ornament, 'check');
                assertEqual(f.tile.menu.items[0].items[0].sensitive, false);
            }
        }],
        ['unit: current-mode ornament has a scoped green style rule', () => {
            const [, bytes] = Gio.File.new_for_path(`${GLib.get_current_dir()}/suite.css`).load_contents(null);
            const css = new TextDecoder().decode(bytes);
            assert(/\.hsx2-display-mode-current\s+\.popup-menu-ornament\s*\{\s*color:\s*#33d17a;\s*\}/.test(css),
                'only the current display mode ornament should be green');
        }],
        ['unit: pending switch keeps actual mode check but disables choices without hiding Settings', () => {
            const f = fixture();
            f.view.setState({...state, busy: true, available: false});
            assertEqual(f.tile.subtitle, 'Extend');
            assertEqual(f.tile.menu.header[2], 'Applying display configuration…');
            assert(f.tile.menu.items[0].items.every(i => !i.sensitive));
            assertEqual(f.tile.menu.items.at(-1).sensitive, true);
        }],
        ['unit: custom configuration is not falsely checked', () => {
            const f = fixture();
            f.view.setState({...state, current: null});
            assertEqual(f.tile.subtitle, 'Custom Layout');
            assertEqual(f.tile.checked, false);
            assert(f.tile.menu.items[0].items.every(i => i.ornament === 'none'));
        }],
        ['unit: one display disables mode choices, but Display Settings stays usable', () => {
            const f = fixture();
            f.view.setState({...state, current: null, available: false});
            assertEqual(f.tile.subtitle, 'Single Display');
            assertEqual(f.tile.checked, false);
            assert(f.tile.menu.items[0].items.every(i => i.sensitive === false));
            const action = f.tile.menu.items.at(-1);
            assertEqual(action.desktopFile, 'gnome-display-panel.desktop');
            assertEqual(action.sensitive, true);
        }],
        ['unit: setState reuses existing PopupMenuItems when mode list is unchanged (prevents ClickGesture disposed warning)', () => {
            const f = fixture();
            f.view.setState(state);
            const [mirrorItem, extendItem] = f.tile.menu.items[0].items;
            f.view.setState({...state, busy: true, available: false});
            assertEqual(f.tile.menu.items[0].items[0], mirrorItem, 'mirror item reused on busy update');
            assertEqual(f.tile.menu.items[0].items[1], extendItem, 'extend item reused on busy update');
            assert(!mirrorItem.destroyed && !extendItem.destroyed, 'reused items are not destroyed mid-click');
            f.view.setState({...state, current: modes[0], busy: false, available: true});
            assertEqual(f.tile.menu.items[0].items[0], mirrorItem, 'mirror item still reused on selection update');
            assert(mirrorItem.styleClasses.has('hsx2-display-mode-current'), 'new current gets green class');
            assert(!extendItem.styleClasses.has('hsx2-display-mode-current'), 'previous current loses green class');
        }],
        ['unit: output switches show actual state, guard last output, suppress sync callbacks and reuse rows', () => {
            const f=fixture();const displays=[
                {connector:'eDP-1',title:'Built-in · eDP-1',enabled:false,sensitive:true,primary:false},
                {connector:'HDMI-1',title:'Acer · HDMI-1',enabled:true,sensitive:false,primary:true},
                {connector:'DP-1',title:'RTK · DP-1',enabled:false,sensitive:true,primary:false}];
            f.view.setState({...state,displays,modeAvailable:false});
            const section=f.tile.menu.items[2];assertEqual(section.items.length,3);
            assertEqual(section.items[1].state,true);assertEqual(section.items[1].sensitive,false);
            assert(section.items[1].label.text.includes('Primary'));
            section.items[0].setToggleState(true);
            assertEqual(f.selected[0].connector,'eDP-1');assertEqual(f.selected[0].enabled,true);
            const row=section.items[0];
            f.view.setState({...state,displays,busy:true,available:false,modeAvailable:false});
            assertEqual(section.items[0],row);assertEqual(row.state,false);
            assertEqual(f.selected.length,1,'programmatic update must not trigger switch');
            assert(section.items.every(i=>!i.sensitive));
        }],
        ['unit: hotplug replaces output rows but stale disposed switch callbacks cannot change displays', () => {
            const f=fixture();
            const outputs=[{connector:'DP-1',title:'RTK',enabled:true,sensitive:true}];
            f.view.setState({...state,displays:outputs});
            const stale=f.tile.menu.items[2].items[0];
            f.view.setState({...state,displays:[]});
            stale.emit('toggled',false);
            assertEqual(f.selected.length,0);
        }],
        ['unit: destroying a view destroys its detached submenu, tile and indicator', () => {
            const f = fixture();
            const menu = f.tile.menu;
            f.view.destroy();
            assert(menu.destroyed);
            assert(f.tile.destroyed);
            assert(f.indicator.destroyed);
            assertEqual(f.indicator.quickSettingsItems.length, 0);
        }],
    ];
}
