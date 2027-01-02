// Headless unit: real methods run against fakes that offer only the members
// GNOME 50.6 has, so a call to a name that is gone fails here as it does there.
import GLib from 'gi://GLib';

const ALT_TAB = 'modules/alienware-advanced-alt-tab@hsx2coder/src';
const TOPBAR = 'modules/alienware-topbar@hsx2coder/subsystems';

function slice(path, from, to) {
    const source = new TextDecoder().decode(GLib.file_get_contents(path)[1]);
    const start = source.indexOf(from), end = source.indexOf(to, start);
    if (start === -1 || end === -1)
        throw new Error(`${path}: no block ${from} .. ${to}`);
    return source.slice(start, end);
}

function evaluate(body, mocks, result) {
    return new Function(...Object.keys(mocks), `${body}\nreturn ${result};`)(...Object.values(mocks));
}

// --- clipboard 'clear all' dialog ---

const KEY_Escape = 0xff1b;

function dialog() {
    class ModalDialog {
        constructor(...args) {
            this.keys = {};
            this.closed = 0;
            this.contentLayout = {add_child() {}};
            this._init(...args);
        }

        _init() {}
        // Dialog.addButton of the Shell: a falsy key registers nothing
        setButtons(buttons) {
            for (const button of buttons) {
                if (button.key)
                    this.keys[button.key] = button;
            }
        }

        open() { opened.push(this); }
        close() { this.closed++; }
    }
    const opened = [];
    class Widget { add_child() {} }
    const DialogManager = evaluate(
        slice(`${TOPBAR}/widgets/clipboard/confirmDialog.js`, 'export class DialogManager', '\n);').replace('export ', '') + '\n);',
        {
            St: {BoxLayout: Widget, Label: Widget},
            GObject: {registerClass: c => c},
            Clutter: {KEY_Escape, ActorAlign: {CENTER: 2}},
            ModalDialog: {ModalDialog},
        }, 'DialogManager');
    return {manager: new DialogManager(), opened};
}

// --- app icon menu in the switcher ---

function appIcon() {
    const signals = [];
    const added = [];
    class AppMenu {
        constructor() {
            this.actor = {};
            this.items = [{}, {}];
        }

        setApp() {}
        connect() {}
        connectObject() {}
        open() { this.isOpen = true; }
        addMenuItem(item) { added.push(item); this.items.push(item); }
        _getMenuItems() { return this.items; }
    }
    class Item {
        constructor(label) { this.label = label; }
        connect() {}
    }
    const mocks = {
        St: {Side: {LEFT: 3}},
        AppMenu,
        Main: {uiGroup: {add_child() {}}},
        BoxPointer: {PopupAnimation: {FULL: 1}},
        Clutter: {ScrollDirection: {DOWN: 1}},
        PopupMenu: {PopupMenuItem: Item, PopupSeparatorMenuItem: class {}},
        _: text => text,
    };
    const methods = evaluate('',
        mocks, `{${slice(`${ALT_TAB}/switcherItems.js`, 'popupMenu(side', '_onMenuPoppedDown() {')}}`);
    const popup = evaluate('',
        mocks, `{${slice(`${ALT_TAB}/windowSwitcherPopup.js`, '_openAppIconMenu() {', '_openNewWindow() {')}}`);
    const icon = {
        ...methods,
        app: {},
        _menu: null,
        // PopupMenuManager of Shell 50
        _menuManager: {addMenu() {}},
        emit: (...args) => signals.push(args.join()),
    };
    popup._items = [icon];
    popup._selectedIndex = 0;
    popup._getSelectedTarget = () => ({cachedWindows: [{}, {}]});
    return {icon, popup, signals, added};
}

// --- middle click on the Show Apps icon ---

function showAppsIcon() {
    const calls = [];
    let press = null;
    class ShowAppsIcon {
        connect(signal, fn) {
            if (signal === 'button-press-event')
                press = fn;
        }
    }
    const methods = evaluate('', {
        ShowAppsIcon,
        Main: {overview: {toggle: () => calls.push('overview')}},
        Clutter: {BUTTON_SECONDARY: 3, BUTTON_MIDDLE: 2, EVENT_STOP: true, EVENT_PROPAGATE: false},
    }, `{${slice(`${ALT_TAB}/switcherList.js`, '_getShowAppsIcon() {', '_onDestroy() {')}}`);
    methods._opt = {colorStyle: {}};
    methods._wsp = {_actions: {openPrefsWindow: () => calls.push('prefs')}};
    methods._getShowAppsIcon();
    return {click: button => press(null, {get_button: () => button}), calls};
}

// --- system monitor colours ---

function coglColorFromString() {
    // the statics Cogl 18 has
    class Color {
        constructor(fields) { Object.assign(this, fields); }
        static from_string(text) {
            return text === '#00ff00' ? [true, new Color({red: 0, green: 255, blue: 0, alpha: 255})] : [false, new Color({})];
        }
    }
    return evaluate(
        slice(`${TOPBAR}/system-monitor/extension.js`, 'function cogl_color_from_string', 'function clutter_color_from_string'),
        {Cogl: {Color}, sm_log: () => {}}, 'cogl_color_from_string');
}

// --- taskbar: members the Shell's modules no longer export ---

const DTP = 'modules/alienware-dash-to-panel@hsx2coder';

function scrollIntoView() {
    const times = [];
    const source = slice(`${DTP}/utils.js`, 'const SCROLL_TIME', '\n') + '\n' +
        slice(`${DTP}/utils.js`, 'export const ensureActorVisibleInScrollView', '/**\n *  ColorUtils')
            .replace('export ', '');
    const scroll = evaluate(source, {
        animate: (adjustment, options) => times.push(options.time),
        mergeObjects: Object.assign,
        Util: {}, // misc/util.js exports no SCROLL_TIME
    }, 'ensureActorVisibleInScrollView');
    const adjustment = {get_values: () => [0, 0, 500, 0, 0, 100]};
    const view = {vadjustment: adjustment, hadjustment: adjustment};
    scroll(view, {get_allocation_box: () => ({x1: 300, x2: 340, y1: 0, y2: 40}), get_parent: () => view}, 0);
    return times;
}

function showLabel() {
    const times = [];
    const show = evaluate(
        slice(`${DTP}/appIcons.js`, 'export function ItemShowLabel', '/**\n * A wrapper class').replace('export ', ''), {
            Dash: {},
            St: {Side: {TOP: 0, RIGHT: 1, BOTTOM: 2, LEFT: 3}},
            Main: {layoutManager: {findMonitorForActor: () => ({x: 0, width: 1000})}},
            Utils: {animate: (label, options) => times.push(options.time)},
            LABEL_GAP: 5,
        }, 'ItemShowLabel');
    show.call({
        _labelText: 'x',
        label: {
            set_text() {}, show() {}, set_position() {},
            get_theme_node: () => ({get_length: () => 0}),
            get_width: () => 20, get_height: () => 10,
        },
        allocation: {x1: 0, x2: 40, y1: 0, y2: 40},
        get_transformed_position: () => [100, 100],
        _dtpPanel: {geom: {position: 2}},
    });
    return times;
}

function dragOverEmptyTaskbar() {
    const inserted = [];
    let highlighted = false;
    // exported by ui/dash.js; its EmptyDropTargetItem is not
    class DashItemContainer {
        setChild(child) { this.child = child; }
        show() { this.shown = true; }
    }
    const methods = evaluate('', {
        Dash: {DashItemContainer},
        St: {Bin: class { constructor(params) { Object.assign(this, params); } }},
        DND: {addDragMonitor() {}},
    }, `{${slice(`${DTP}/taskbar.js`, '_onDragBegin() {', '_onDragCancelled() {')}}`);
    Object.assign(methods, {
        iconSize: 32,
        _onDragMotion() {},
        _box: {get_n_children: () => 0, insert_child_at_index: child => inserted.push(child)},
        _toggleFavoriteHighlight: on => (highlighted = on),
    });
    methods._onDragBegin();
    return {inserted, highlighted: () => highlighted};
}

export function run({assertEqual}) {
    return [
        ['unit: Esc cancels the clear-all dialog and it can be opened again', () => {
            const {manager, opened} = dialog();
            let confirmed = 0;
            const open = () => manager.open('t', 'm', 's', 'ok', 'cancel', () => confirmed++);
            open();
            const button = opened[0].keys[KEY_Escape];
            assertEqual(typeof button?.action, 'function', 'no button on Esc');
            button.action();
            assertEqual(opened[0].closed, 1);
            assertEqual(confirmed, 0, 'Esc confirmed the action');
            open();
            assertEqual(opened.length, 2, 'manager still holds the closed dialog');
        }],
        ['unit: app icon menu opens and gets the window actions', () => {
            const {popup, signals, added} = appIcon();
            popup._openAppIconMenu();
            assertEqual(signals.join(' '), 'menu-state-changed,true sync-tooltip');
            assertEqual(added.slice(1).map(i => i.label).join('|'),
                'Move 2 Windows to New Workspace|Move 2 Windows to Current WS/Monitor|Force Quit|Close 2 Windows');
        }],
        ['unit: middle click on Show Apps opens the preferences', () => {
            const {click, calls} = showAppsIcon();
            assertEqual(click(2), true);
            assertEqual(calls.join(), 'prefs');
        }],
        ['unit: a colour string that does not parse becomes opaque red', () => {
            const parse = coglColorFromString();
            const bad = parse('nonsense');
            assertEqual([bad.red, bad.green, bad.blue, bad.alpha].join(), '255,0,0,255');
            assertEqual(parse('#00ff00').green, 255);
        }],
        // seconds, the unit of Utils.animate; NaN makes both of these jump
        ['unit: scrolling an icon into view is animated', () => {
            assertEqual(scrollIntoView().join(), '0.1');
        }],
        ['unit: the taskbar label fades in', () => {
            assertEqual(showLabel().join(), '0.15');
        }],
        ['unit: a drag over an empty taskbar gets a drop target', () => {
            const {inserted, highlighted} = dragOverEmptyTaskbar();
            assertEqual(inserted.length, 1);
            assertEqual(inserted[0].shown, true);
            assertEqual(inserted[0].child.style, 'width: 32px; height: 32px;');
            assertEqual(highlighted(), true);
        }],
    ];
}
