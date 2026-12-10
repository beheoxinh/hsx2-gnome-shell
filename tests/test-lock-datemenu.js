import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// GNOME swaps every DateMenu's event source on each session mode change and
// rebuilds its month grid each time: ~8 ms per menu at lock and ~30 ms at
// unlock, inside the unlock transition. The pooled dash-to-panel menus are
// parked off stage while locked, so keepEventSource() lets them keep their
// D-Bus source across the lock. Run here against stand-ins for GNOME's
// classes, so the lock → unlock cycle is exercised without a shell.

function readText(relPath) {
    const file = Gio.File.new_for_path(GLib.get_current_dir() + '/' + relPath);
    const [ok, bytes] = file.load_contents(null);
    if (!ok)
        throw new Error(`Cannot read ${relPath}`);
    return new TextDecoder().decode(bytes);
}

const PANEL = 'modules/alienware-dash-to-panel@hsx2coder/panel.js';

function loadKeepEventSource(src, DateMenu, Calendar, Main) {
    const start = src.indexOf('function keepEventSource(dateMenu) {');
    if (start === -1)
        throw new Error('keepEventSource not found in panel.js');
    const end = src.indexOf('\n}\n', start);
    const body = src.slice(start, end + 2);
    // eslint-disable-next-line no-new-func
    return new Function('DateMenu', 'Calendar', 'Main', `${body}\nreturn keepEventSource;`)(DateMenu, Calendar, Main);
}

// GNOME's DateMenuButton event source plumbing (dateMenu.js), reduced
function makeWorld() {
    const log = [];
    class EventSourceBase {
        destroy() {
            this.destroyed = true;
        }
    }
    class DBusEventSource extends EventSourceBase {}
    class EmptyEventSource extends EventSourceBase {}
    const Main = {sessionMode: {isLocked: false, showCalendarEvents: true}};
    class DateMenuButton {
        _getEventSource() {
            log.push('new D-Bus source');
            return new DBusEventSource();
        }

        _setEventSource(source) {
            log.push('rebuild');
            this._eventSource?.destroy();
            this._eventSource = source;
        }

        _sessionUpdated() {
            const source = Main.sessionMode.showCalendarEvents
                ? this._getEventSource() : new EmptyEventSource();
            this._setEventSource(source);
        }
    }
    return {log, Main, DateMenuButton, DBusEventSource, EmptyEventSource};
}

const LOCKED = {isLocked: true, showCalendarEvents: false};
const USER = {isLocked: false, showCalendarEvents: true};

export function run({assert}) {
    const src = readText(PANEL);

    return [
        ['a pooled date menu keeps its calendar source through lock and unlock (no rebuilds)', () => {
            const w = makeWorld();
            const keep = loadKeepEventSource(src, {DateMenuButton: w.DateMenuButton}, {DBusEventSource: w.DBusEventSource}, w.Main);
            const menu = new w.DateMenuButton();
            menu._sessionUpdated();   // GNOME's constructor
            keep(menu);
            const source = menu._eventSource;
            w.log.length = 0;

            for (let cycle = 0; cycle < 3; cycle++) {
                w.Main.sessionMode = LOCKED;
                menu._sessionUpdated();
                assert(menu._eventSource === source && !source.destroyed, `lock ${cycle}: the D-Bus source must stay`);
                w.Main.sessionMode = USER;
                menu._sessionUpdated();
                assert(menu._eventSource === source && !source.destroyed, `unlock ${cycle}: the D-Bus source must be reused`);
            }
            assert(w.log.length === 0, `no new source and no rebuild across lock cycles, got: ${w.log.join(', ')}`);
        }],
        ['outside the lock it follows GNOME: events off clears them, events on makes a new source', () => {
            const w = makeWorld();
            const keep = loadKeepEventSource(src, {DateMenuButton: w.DateMenuButton}, {DBusEventSource: w.DBusEventSource}, w.Main);
            const menu = new w.DateMenuButton();
            menu._sessionUpdated();
            keep(menu);
            const source = menu._eventSource;

            w.Main.sessionMode = {isLocked: false, showCalendarEvents: false};
            menu._sessionUpdated();
            assert(menu._eventSource instanceof w.EmptyEventSource && source.destroyed,
                'an unlocked mode without calendar events must drop the D-Bus source like GNOME');
            w.Main.sessionMode = USER;
            menu._sessionUpdated();
            assert(menu._eventSource instanceof w.DBusEventSource && menu._eventSource !== source,
                'back in the user session a fresh D-Bus source must be made');
            // a source already empty stays GNOME's business while locked too
            w.Main.sessionMode = {isLocked: false, showCalendarEvents: false};
            menu._sessionUpdated();
            w.Main.sessionMode = LOCKED;
            w.log.length = 0;
            menu._sessionUpdated();
            assert(w.log.join() === 'rebuild', `locked with no D-Bus source: GNOME's swap, got ${w.log.join(', ')}`);
        }],
        ['without GNOME\'s event source methods nothing is overridden', () => {
            const w = makeWorld();
            class Bare {}
            const keep = loadKeepEventSource(src, {DateMenuButton: Bare}, {DBusEventSource: w.DBusEventSource}, w.Main);
            const menu = new Bare();
            keep(menu);
            assert(!Object.hasOwn(menu, '_getEventSource') && !Object.hasOwn(menu, '_setEventSource'),
                'a GNOME without _getEventSource/_setEventSource must be left alone');
        }],
        ['only new pooled date menus get keepEventSource', () => {
            const start = src.indexOf('    _getPanelMenu(propName, constr) {');
            const body = src.slice(start, src.indexOf('\n    }\n', start));
            assert(start !== -1 && /if \(propName === 'dateMenu'\) keepEventSource\(panelMenu\)/.test(body),
                '_getPanelMenu must call keepEventSource on a new dateMenu');
            assert(src.includes("import * as Calendar from 'resource:///org/gnome/shell/ui/calendar.js'"),
                'panel.js must import Calendar for DBusEventSource');
        }],
    ];
}
