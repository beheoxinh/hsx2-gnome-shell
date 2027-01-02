// Unit test: what the media popup, the taskbar badges, the window switcher and
// the transfer card of the desktop show against what their sources say. Runs
// the real classes on fakes (no D-Bus, no shell).
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const DTP = 'modules/alienware-dash-to-panel@hsx2coder';
const AAT = 'modules/alienware-advanced-alt-tab@hsx2coder';
const DING = 'modules/alienware-desktop-enable-gnome@hsx2coder/app';

/** One class or function of a source file, built with fakes for what the file imports. */
function classFrom(path, start, end, names) {
    const src = new TextDecoder().decode(GLib.file_get_contents(path)[1]);
    const at = src.indexOf(start);
    const body = src.slice(at, src.indexOf(end, at) + end.length).replace(/^export /, '');
    return new Function(...Object.keys(names), `return (${body.replace(/^(const|var) \w+ = /, '')});`)(
        ...Object.values(names));
}

class Actor {
    constructor(props) {
        this._init(props);
    }
    _init(props) {
        this._handlers = [];
        this.sent = [];
        Object.assign(this, props);
    }
    connect(signal, handler) {
        return this._handlers.push({signal, handler});
    }
    emit(signal, ...args) {
        this.sent.push([signal, ...args]);
        for (const h of this._handlers) {
            if (h.signal === signal && !h.blocked)
                h.handler(this, ...args);
        }
    }
    block_signal_handler(id) { this._handlers[id - 1].blocked = true; }
    unblock_signal_handler(id) { this._handlers[id - 1].blocked = false; }
    disconnect(id) { this.block_signal_handler(id); }
    destroy() {} // the ::destroy signal is emitted by the case that needs it
    add_child() {}
    add_style_class_name() {}
    is_mapped() { return true; }
}

class FakeSlider extends Actor {
    constructor() {
        super();
        this._value = 0;
    }
    get value() { return this._value; }
    set value(v) {
        if (this._value === v) return; // BarLevel does not notify then
        this._value = v;
        this.emit('notify::value');
    }
    // as Shell's Slider does: steps add up from the last value the user set
    step(delta) {
        this._unsnappedValue = (this._unsnappedValue ?? this._value) + delta;
        this.value = this._unsnappedValue;
    }
}

/**
 * The position bar, with a player that answers a Position query on answer().
 * wait(ms) advances the clock of the timers.
 */
function progressSlider() {
    const queries = [];
    const timers = new Map();
    let lastTimer = 0;
    let now = 0;
    const ProgressSlider = classFrom(`${DTP}/media/utils/ui/ProgressSlider.js`,
        'class ProgressSlider extends St.BoxLayout {', '\n  }', {
            St: {BoxLayout: Actor, Label: Actor},
            Slider: {Slider: FakeSlider},
            Clutter: {ActorAlign: {}},
            GLib: {
                SOURCE_CONTINUE: true,
                timeout_add: (_priority, ms, run) => {
                    timers.set(++lastTimer, {ms, run, due: now + ms});
                    return lastTimer;
                },
                source_remove: id => timers.delete(id),
                Variant: class {},
            },
            Gio: {
                Cancellable: class { is_cancelled() { return false; } cancel() {} },
                DBusCallFlags: {},
                DBus: {session: {call: (name, ...args) => queries.push({name, done: args.at(-1)})}},
            },
        });
    const slider = new ProgressSlider();
    const answer = seconds => {
        const query = queries.shift();
        query?.done({call_finish: () => ({recursiveUnpack: () => [seconds * 1e6]})}, null);
        return query?.name ?? null;
    };
    const wait = ms => {
        const until = now + ms;
        for (;;) {
            const [id, timer] = [...timers].sort((a, b) => a[1].due - b[1].due)[0] ?? [];
            if (!timer || timer.due > until)
                break;
            now = timer.due;
            if (timer.run())
                timer.due += timer.ms;
            else
                timers.delete(id);
        }
        now = until;
    };
    const seeks = () => slider.sent.filter(([signal]) => signal === 'seek').map(([, s]) => s).join();
    return {slider, answer, wait, seeks};
}
/** The bar of a playing 200 s track that shows 0:50, no query or timer due. */
function playingBar() {
    const bar = progressSlider();
    bar.slider.setPlayerName('org.mpris.MediaPlayer2.a');
    bar.slider.updatePlaybackState(true, track('/a', 200));
    bar.answer(50);
    return bar;
}
const track =(id, seconds) => ({'mpris:trackid': id, 'mpris:length': seconds * 1e6});

function playerHandlers(players, current) {
    const Handlers = classFrom(`${DTP}/media/utils/indicator/IndicatorPlayerHandlers.js`,
        'export class IndicatorPlayerHandlers {', '\n}', {GLib});
    const nothing = new Proxy({}, {get: () => () => {}});
    const state = {_currentPlayer: current, autoSwitchBlocked: false, refreshMultiPlayingState() {}};
    return [new Handlers({
        _state: state,
        _manager: {getPlayerInfo: name => ({status: players[name]}), startPositionPolling() {}},
        _uiUpdater: nothing,
    }), state];
}

/**
 * MprisPlayer with one player added on a proxy like a real one made without
 * interface info: its bus signals come as g-signal, connectSignal never fires.
 */
async function seekingPlayer() {
    const Player = classFrom(`${DTP}/media/utils/mpris/MprisPlayer.js`, 'export class MprisPlayer {', '\n}',
        {GLib, Gio, MprisConstants: {MPRIS_PREFIX: 'org.mpris.MediaPlayer2'}, MprisUtils: {}});
    const seeked = [];
    const manager = {_operationsPaused: false, _onSeeked: (name, position) => seeked.push(`${name} ${position / 1e6}`)};
    for (const key of ['_proxies', '_errorCounts', '_proxySignals', '_identities', '_desktopEntries',
        '_instanceMetadata', '_playerPositions', '_positionQueryAt', '_positionStamps'])
        manager[key] = new Map();
    manager._pendingProxies = new Set();
    const proxy = new Actor({g_name_owner: ':1.42', connectSignal: () => 1, disconnectSignal() {}});
    const player = new Player(manager);
    player._createProxy = async () => proxy;
    player._fetchRootProperties = async () => ({properties: {}});
    player._updateInstanceMetadata = () => {};
    await player.addPlayer('a');
    const signal = (name, seconds) =>
        proxy.emit('g-signal', ':1.42', name, new GLib.Variant('(x)', [seconds * 1e6]));
    return {player, manager, signal, seeked};
}

/** The open media popup with its window monitoring on; focusOn(actor) moves the key focus. */
function openPopup() {
    const watched = () => ({
        handlers: {},
        connectObject(...args) {
            for (let i = 0; i + 1 < args.length; i += 2)
                this.handlers[args[i]] = args[i + 1];
        },
        disconnectObject() {},
    });
    const popup = {inner: {}, focus: null, closed: 0};
    const stage = Object.assign(watched(), {connect: () => 1, disconnect() {}, get_key_focus: () => popup.focus});
    const Handlers = classFrom(`${DTP}/media/utils/indicator/IndicatorEventHandlers.js`,
        'export class IndicatorEventHandlers {', '\n}', {
            Clutter: {},
            GLib: {timeout_add: () => 1, source_remove() {}},
            Main: {overview: watched(), layoutManager: watched()},
            global: {stage, display: watched(), window_manager: watched()},
        });
    const handlers = new Handlers({
        _state: {_sessionChanging: false},
        menu: {isOpen: true, actor: {contains: actor => actor === popup.inner}, close: () => popup.closed++},
    });
    handlers.setupWindowMonitoring();
    handlers._menuJustOpened = false; // the 100 ms after opening are over
    popup.focusOn = actor => {
        popup.focus = actor;
        stage.handlers['notify::key-focus']();
    };
    return popup;
}

/** The badges, with the bus names being watched in `watches`. */
function badges() {
    const watches = new Map();
    let last = 0;
    const session = {
        signal_subscribe: () => 1,
        signal_unsubscribe() {},
        own_name: () => 1,
        unown_name() {},
        watch_name: (name, _flags, _appeared, vanished) => {
            watches.set(++last, {name, vanished});
            return last;
        },
        unwatch_name: id => watches.delete(id),
    };
    const Monitor = classFrom(`${DTP}/notificationsMonitor.js`,
        'export const NotificationsMonitor = class extends EventEmitter {', '\n}', {
            EventEmitter: class { emit() {} },
            Gio: {DBus: {session}, DBusSignalFlags: {}, BusNameOwnerFlags: {}, BusNameWatcherFlags: {}},
            Shell: {},
            Main: {},
            MessageTray: {},
            Utils: {GlobalSignalsHandler: class { add() {} destroy() {} }},
            tracker: null,
            knownIdMappings: {},
        });
    const monitor = new Monitor();
    const send = (sender, app, values) => monitor._handleLauncherUpdate(sender, {
        deep_unpack: () => [`application://${app}`, Object.fromEntries(
            Object.entries(values).map(([key, value]) => [key, {unpack: () => value}]))],
    });
    const quit = sender => {
        for (const watch of [...watches.values()].filter(({name}) => name === sender))
            watch.vanished(null, sender);
    };
    const shown = app => monitor.getState({id: app})?.total ?? 0;
    return {monitor, watches, send, quit, shown};
}

function listProvider(wsp, opt = {}) {
    const workspace = {index: () => 0};
    const Provider = classFrom(`${AAT}/src/listProvider.js`, 'export class ListProvider {', '\n}', {
        Shell: {WindowTracker: {get_default: () => ({get_window_app: () => null})}},
        SystemActions: {},
        Enum: {
            FilterMode: {ALL: 1, WORKSPACE: 2, MONITOR: 3},
            GroupMode: {NONE: 1, CURRENT_MON_FIRST: 2, APPS: 3, WORKSPACES: 4},
            SortingMode: {MRU: 1, STABLE_SEQUENCE: 2, STABLE_CURRENT_FIRST: 3},
        },
        Util: {getWindows: () => wsp.windows},
        global: {workspace_manager: {get_active_workspace: () => workspace}},
        isPortalPickerApp: () => false,
        isPortalPickerWindow: () => false,
    });
    const win = (title, monitor = 0) => ({
        title, get_title: () => title, get_monitor: () => monitor, get_workspace: () => workspace,
    });
    wsp.windows = wsp.windows.map(args => win(...args));
    return new Provider({_winFilterMode: 1, _groupMode: 1, ...wsp}, {MINIMIZED_LAST: true, ...opt});
}
/** A transfer card, with the text it has shown in `shown`. */
function transferCard(items) {
    const Card = classFrom(`${DING}/fileProgressManager.js`, 'var FileProgressItem = class {', '\n}', {Gio, GLib, _: s => s});
    const shown = [];
    const card = new Card({
        _queue: [], _stopPulse() {},
        _syncUI() {
            if (shown.at(-1) !== card._detailText())
                shown.push(card._detailText());
        },
    }, 'id', 'MOVE', items, null);
    return {card, shown};
}
const fileOp = (name, names) => classFrom(`${DING}/localFileOps.js`, `async function ${name}(`, '\n}', {
    Gio: {...Gio, FileType: Gio.FileType, FileCopyFlags: Gio.FileCopyFlags,
        File: {new_for_uri: uri => ({get_basename: () => uri, get_child: child => child})}},
    GLib, _: s => s, ...names,
});

const titles = list => list.map(w => w.title).join(', ');

export function run({assertEqual}) {
    return [
        ['unit: a paused player shows its own position after a switch of tabs', () => {
            const {slider, answer} = progressSlider();
            slider.setPlayerName('org.mpris.MediaPlayer2.a');
            slider.updatePlaybackState(true, track('/a', 300));
            answer(10);
            slider.setPlayerName('org.mpris.MediaPlayer2.b');
            slider.updatePlaybackState(false, track('/b', 200));
            assertEqual(slider._currentTimeLabel.text, '0:00', 'not known yet');
            answer(83);
            assertEqual(slider._currentTimeLabel.text, '1:23', 'position of the paused player');
        }],
        ['unit: an answer for the previous player does not leave the paused one without position', () => {
            const {slider, answer} = progressSlider();
            slider.setPlayerName('org.mpris.MediaPlayer2.a');
            slider.updatePlaybackState(true, track('/a', 300));
            slider.setPlayerName('org.mpris.MediaPlayer2.b'); // a has not answered yet
            slider.updatePlaybackState(false, track('/b', 200));
            answer(10);
            assertEqual(slider._currentTimeLabel.text, '0:00', 'position of a is not shown for b');
            assertEqual(answer(83), 'org.mpris.MediaPlayer2.b', 'b is asked');
            assertEqual(slider._currentTimeLabel.text, '1:23', 'position of b');
        }],
        ['unit: the wheel and the arrow keys on the position bar seek', () => {
            const {slider, wait, seeks} = playingBar();
            assertEqual(seeks(), '', 'the clock itself does not seek');
            slider._positionSlider.value = 0.27; // Slider adds 2 % per step, without a drag
            assertEqual(slider._currentTimeLabel.text, '0:54', 'time next to the bar');
            wait(150);
            assertEqual(seeks(), '54', 'seconds to seek to');
            slider._positionSlider.emit('drag-begin');
            slider._positionSlider.value = 0.5;
            wait(150);
            assertEqual(seeks(), '54', 'a drag seeks at its end only');
            slider._positionSlider.emit('drag-end');
            assertEqual(seeks(), '54,100', 'and once');
        }],
        ['unit: steps of the wheel send one seek when they stop', () => {
            const {slider, answer, wait, seeks} = playingBar();
            for (const value of [0.27, 0.29, 0.31]) {
                slider._positionSlider.value = value;
                wait(100);
            }
            assertEqual(seeks(), '', 'nothing while the steps go on');
            wait(50);
            assertEqual(seeks(), '62', 'one seek to the last value');
            wait(200);
            assertEqual(answer(62), 'org.mpris.MediaPlayer2.a', 'the position is asked again');
        }],
        ['unit: neither a position reply nor Seeked moves the bar between two steps', () => {
            const {slider, answer, wait} = playingBar();
            slider.startPositionUpdate(); // a query is under way
            slider._positionSlider.value = 0.5;
            answer(50);
            assertEqual(slider._currentTimeLabel.text, '1:40', 'after the reply');
            slider.onSeeked(54e6);
            assertEqual(slider._currentTimeLabel.text, '1:40', 'after Seeked of an earlier step');
            wait(150);
            slider.onSeeked(101e6);
            assertEqual(slider._currentTimeLabel.text, '1:41', 'after the seek the player counts again');
        }],
        ['unit: Seeked of the player reaches its listener until the player is dropped', async () => {
            const {player, manager, signal, seeked} = await seekingPlayer();
            signal('Seeked', 54);
            signal('SomethingElse', 60);
            assertEqual(seeked.join(), 'a 54', 'seek made in the player');
            assertEqual(manager._playerPositions.get('a'), 54e6, 'known position');
            player.removePlayerSafe('a', false);
            signal('Seeked', 70);
            assertEqual(seeked.join(), 'a 54', 'no handler left on the proxy');
        }],
        ['unit: the late answer to an older seek does not move the bar back', () => {
            const {slider, wait, seeks} = playingBar();
            for (const value of [0.5, 0.6]) {
                slider._positionSlider.value = value;
                wait(150);
            }
            assertEqual(seeks(), '100,120', 'two seeks');
            slider.onSeeked(100e6);
            assertEqual(slider._currentTimeLabel.text, '2:00', 'after the first answer');
            slider.onSeeked(120e6);
            wait(200);
            slider.onSeeked(30e6);
            assertEqual(slider._currentTimeLabel.text, '0:30', 'a later seek made in the player');
        }],
        ['unit: Seeked does not draw on a popup that is closed', () => {
            const {slider} = playingBar();
            slider.is_mapped = () => false;
            slider.onSeeked(100e6);
            assertEqual(slider._currentTimeLabel.text, '0:50', 'time');
            assertEqual(slider.sliderValue, 0.25, 'bar');
        }],
        ['unit: the popup stays open while the key focus is inside it', () => {
            const popup = openPopup();
            popup.focusOn(popup.inner);
            assertEqual(popup.closed, 0, 'focus on the bar');
            popup.focusOn({});
            assertEqual(popup.closed, 1, 'focus elsewhere');
            popup.focusOn(null);
            assertEqual(popup.closed, 2, 'focus on a window or nothing');
        }],
        ['unit: a step starts from the position the bar shows', () => {
            const {slider, wait, seeks} = playingBar();
            slider._positionSlider.step(0.02);
            wait(350);
            slider.onSeeked(100e6); // the track has gone on
            slider._positionSlider.step(0); // a vertical touchpad scroll
            wait(150);
            assertEqual(slider._currentTimeLabel.text, '1:40', 'no step, no move');
            slider._positionSlider.step(0.02);
            wait(150);
            assertEqual(seeks(), '54,104', 'two steps, two seeks');
        }],
        ['unit: no position is asked between the seek and the pause that follows it', () => {
            const {slider, answer, wait} = playingBar();
            slider.startPositionUpdate(); // the 1 s poll
            answer(50);
            wait(800);
            slider._positionSlider.value = 0.5;
            wait(250); // the seek is out, a tick of the poll is due
            assertEqual(answer(50), null, 'a player that is slow to seek would answer the old position');
            wait(100);
            assertEqual(answer(100), 'org.mpris.MediaPlayer2.a', 'then the poll goes on');
        }],
        ['unit: a pending step is not sent to another player', () => {
            const {slider, wait, seeks} = playingBar();
            slider._positionSlider.value = 0.5;
            slider.setPlayerName('org.mpris.MediaPlayer2.b');
            wait(150);
            assertEqual(seeks(), '', 'no seek');
            slider.setPlayerName('org.mpris.MediaPlayer2.a');
            assertEqual(slider._currentTimeLabel.text, '0:50', 'the first player is where it was');
        }],
        ['unit: a pending step is not sent to another track', () => {
            const {slider, answer, wait, seeks} = playingBar();
            slider._positionSlider.value = 0.5;
            slider.updatePlaybackState(true, track('/next', 300));
            wait(150);
            assertEqual(seeks(), '', 'no seek');
            answer(3);
            assertEqual(slider._currentTimeLabel.text, '0:03', 'the bar follows the new track');
        }],
        ['unit: a drag that begins takes over a pending step', () => {
            const {slider, wait, seeks} = playingBar();
            slider._positionSlider.value = 0.5;
            slider._positionSlider.emit('drag-begin');
            wait(150);
            assertEqual(seeks(), '', 'no seek while the handle is held');
            slider._positionSlider.value = 0.75;
            slider._positionSlider.emit('drag-end');
            assertEqual(seeks(), '150', 'the drag seeks');
        }],
        ['unit: a pending step ends with the bar', () => {
            for (const [how, destroy] of [
                ['destroyed by its parent', slider => slider.emit('destroy')],
                ['destroy()', slider => slider.destroy()],
            ]) {
                const {slider, wait, seeks} = playingBar();
                slider._positionSlider.value = 0.5;
                destroy(slider);
                wait(150);
                assertEqual(seeks(), '', how);
            }
        }],
        ['unit: a seek gives the player the usual D-Bus time to answer', () => {
            const timeouts = [];
            const Manager = classFrom(`${DTP}/media/utils/mpris/MprisManager.js`, 'export class MprisManager {', '\n}', {
                Gio: {DBusCallFlags: {}},
                GLib: {Variant: class {}},
                MprisConstants: {DBUS_TIMEOUT: 10000},
            });
            const manager = Object.create(Manager.prototype);
            manager._playerPositions = new Map();
            manager._bus = {call: (...args) => timeouts.push(args[7])};
            manager.setPosition('org.mpris.MediaPlayer2.a', '/a', 54);
            assertEqual(timeouts.join(), '10000', 'ms');
        }],
        ['unit: a player that appears playing takes over from a paused one', () => {
            const [handlers, state] = playerHandlers({old: 'Paused', fresh: 'Playing', idle: 'Paused'}, 'old');
            handlers.onPlayerAdded('idle');
            assertEqual(state._currentPlayer, 'old', 'a paused one does not');
            handlers.onPlayerAdded('fresh');
            assertEqual(state._currentPlayer, 'fresh', 'player in the panel');
            state.autoSwitchBlocked = true;
            state._currentPlayer = 'old';
            handlers.onPlayerAdded('fresh');
            assertEqual(state._currentPlayer, 'old', 'not when the user chose the player');
        }],
        ['unit: the badge of an app goes with the app', () => {
            const {monitor, watches, send, quit, shown} = badges();
            send(':1.5', 'chat.desktop', {count: 3, 'count-visible': true, urgent: true});
            send(':1.5', 'chat.desktop', {count: 4});
            assertEqual(shown('chat.desktop'), 4, 'badge');
            quit(':1.6');
            assertEqual(shown('chat.desktop'), 4, 'another app quits');
            quit(':1.5');
            assertEqual(shown('chat.desktop'), 0, 'the app quits');
            assertEqual(monitor.getState({id: 'chat.desktop'}), null, 'nor urgent');
            send(':1.7', 'chat.desktop', {count: 1, 'count-visible': true});
            send(':1.8', 'chat.desktop', {count: 2, 'count-visible': true});
            quit(':1.7');
            assertEqual(shown('chat.desktop'), 2, 'a second instance has taken over');
            monitor.destroy();
            assertEqual(watches.size, 0, 'watches left');
        }],
        ['unit: the window search finds đ with the keys of an English keyboard', () => {
            const list = listProvider({windows: [['Hóa đơn tháng 12'], ['Đăng nhập'], ['Editor']]});
            assertEqual(titles(list.getCustomWindowList('don')), 'Hóa đơn tháng 12', 'don');
            assertEqual(titles(list.getCustomWindowList('dang nhap')), 'Đăng nhập', 'dang nhap');
            assertEqual(titles(list.getCustomWindowList('đăng')), 'Đăng nhập', 'typed with its marks');
            assertEqual(titles(list.getCustomWindowList('d')), 'Đăng nhập, Hóa đơn tháng 12, Editor', 'best match first');
        }],
        ['unit: "Current Monitor First" puts the windows of that monitor first', () => {
            const windows = [['a', 1], ['b', 0], ['c', 1], ['d', 0]];
            assertEqual(titles(listProvider({windows, _monitorIndex: 0, _groupMode: 2}).getCustomWindowList()),
                'b, d, a, c', 'grouped');
            assertEqual(titles(listProvider({windows, _monitorIndex: 0, _groupMode: 1}).getCustomWindowList()),
                'a, b, c, d', 'not grouped');
        }],
        ['unit: the transfer card counts items for a move and a delete, bytes for a copy', async () => {
            const no = async () => false;
            const move = fileOp('moveItemsWithProgress', {
                _isInsideSource: no, _isSameFile: async source => source.get_basename() === 'b', _moveFile: no,
            });
            const remove = fileOp('removeItemsWithProgress', {_trashOrDeleteOne: no});
            const moved = transferCard(3);
            await move(['a', 'b', 'c'], 'dir', moved.card);
            assertEqual(moved.shown.join(', '), '0 / 3, 1 / 3, 2 / 3, 3 / 3', 'move');
            const removed = transferCard(2);
            await remove(['a', 'b'], 'trash', removed.card);
            assertEqual(removed.shown.join(', '), '0 / 2, 1 / 2, 2 / 2', 'delete');
            moved.card.setProgress(500, 2000);
            assertEqual(moved.card._detailText(), [500, 2000].map(n => GLib.format_size(n)).join(' / '), 'copy');
        }],
        ['unit: a window preview works again after a refused close, and a double click closes once', () => {
            let now = 1e9, deletes = 0, activations = 0;
            const Preview = classFrom(`${DTP}/windowPreview.js`, 'class Preview extends St.Widget {', '\n  }', {
                St: {Widget: class {}},
                GLib: {get_monotonic_time: () => now},
                Clutter: {Settings: {get_default: () => ({double_click_time: 400})}, EVENT_STOP: true},
                SETTINGS: {get_boolean: key => key === 'group-apps'},
                global: {get_current_time: () => 0},
            });
            const preview = Object.assign(Object.create(Preview.prototype), {
                reactive: true,
                _needsCloseButton: false,
                _previewMenu: {endPeekHere() {}, close() {}},
                window: {delete: () => deletes++},
                activate: () => activations++,
            });
            const click = () => preview._onButtonReleaseEvent({get_button: () => 1});
            preview._onCloseBtnClick();
            now += 90e3;
            preview._onCloseBtnClick();
            click();
            assertEqual([deletes, activations].join(), '1,0', 'the rest of a double click');
            now += 1e6;
            assertEqual(preview.reactive, true, 'hover and clicks still reach it');
            click();
            assertEqual(activations, 1, 'the window is kept and can be picked');
            preview._onCloseBtnClick();
            assertEqual(deletes, 2, 'and asked to close again');
        }],
        ['unit: the transfer card and its tooltip follow Show Rate while the card is up', () => {
            const Manager = classFrom(`${DING}/fileProgressManager.js`, 'var FileProgressManager = class {', '\n}', {GLib, Gtk: {}, _: s => s});
            const manager = Object.create(Manager.prototype);
            const cfg = {showDetail: true, showRate: true, showElapsed: false};
            manager._bubbleConfig = () => cfg;
            const {card: op} = transferCard(1);
            op._totalBytes = 1e9;
            op._doneBytes = 3e8;
            op._startMono -= 10e6;
            let detail, tooltip;
            const widget = {get_children: () => []};
            const card = {
                _dingRefs: {
                    primary: {set_text() {}}, bar: {pulse() {}}, statusSlot: widget, actionSlot: widget,
                    detail: {set_text: text => detail = text, set_visible() {}},
                },
                get_style_context: () => ({add_class() {}, remove_class() {}}),
                set_tooltip_text: text => tooltip = text,
            };
            const rates = showRate => {
                cfg.showRate = showRate;
                manager._updateCard(card, op);
                return [detail, tooltip].map(text => text.includes('/s)')).join();
            };
            assertEqual(rates(true), 'true,true', 'detail line and tooltip');
            assertEqual(rates(false), 'false,false', 'turned off');
            assertEqual(rates(true), 'true,true', 'turned on again');
        }],
        ['unit: the bar of a folder copy does not go back', async () => {
            const file = tree => ({
                tree,
                get_basename: () => 'folder',
                get_child: name => file(tree[name]),
                make_directory_async_promise: async () => {},
                copy_async(_dest, _flags, _priority, _cancellable, progress, done) {
                    for (const bytes of [0, tree / 2, tree])
                        progress(bytes, tree);
                    done(this, null);
                },
                copy_finish() {},
            });
            const names = {
                DEFAULT_COPY_FLAGS: 0,
                NESTED_COPY_FLAGS: 0,
                FileUtils: {enumerateDir: async dir => Object.entries(dir.tree).map(([name, tree]) => ({
                    get_name: () => name,
                    get_file_type: () => typeof tree === 'object' ? Gio.FileType.DIRECTORY : Gio.FileType.REGULAR,
                }))},
                _getFileSize: async source => source.tree,
            };
            names._copyFileWithProgress = fileOp('_copyFileWithProgress', names);
            const steps = [];
            const folder = file({one: 100, sub: {two: 100, three: 100}, four: 100});
            const bytes = await fileOp('_copyDirRecursive', names)(folder, folder,
                {setProgress: done => steps.push(done), setSecondaryLabel() {}}, {is_cancelled: () => false}, 1000, 1400);
            assertEqual(bytes, 400, 'size of the folder');
            assertEqual(steps.join(), [...steps].sort((a, b) => a - b).join(), 'bytes done');
            assertEqual(steps.at(-1), 1400, 'at the end');
        }],
    ];
}
