// Unit test: taskbar badges that follow the bus name of the app that set them.
// Runs the real class on a fake session bus (no D-Bus, no shell).
import GLib from 'gi://GLib';

const DTP = 'modules/alienware-dash-to-panel@hsx2coder';

/** The badge monitor, with the bus names being watched in `watches`. */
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
    const src = new TextDecoder().decode(GLib.file_get_contents(`${DTP}/notificationsMonitor.js`)[1]);
    const start = 'export const NotificationsMonitor = ';
    const body = src.slice(src.indexOf(start) + start.length,
        src.indexOf('\n}', src.indexOf(start)) + 2);
    const fakes = {
        EventEmitter: class { emit() {} },
        Gio: {DBus: {session}, DBusSignalFlags: {}, BusNameOwnerFlags: {}, BusNameWatcherFlags: {}},
        Shell: {},
        Main: {},
        Utils: {GlobalSignalsHandler: class { add() {} destroy() {} }},
        tracker: null,
        knownIdMappings: {},
    };
    const Monitor = new Function(...Object.keys(fakes), `return (${body});`)(...Object.values(fakes));
    let monitor = new Monitor();
    const send = (sender, uri, count) => monitor._handleLauncherUpdate(sender, {
        deep_unpack: () => [uri, {count: {unpack: () => count}, 'count-visible': {unpack: () => count > 0}}],
    });
    const quit = sender => {
        for (const watch of [...watches.values()].filter(({name}) => name === sender))
            watch.vanished(null, sender);
    };
    const shown = app => monitor.getState({id: app})?.total ?? 0;
    // the suite is torn down on lock and built again on unlock
    const lock = () => monitor.destroy();
    const unlock = () => {
        monitor = new Monitor();
    };
    return {watches, send, quit, shown, lock, unlock};
}

export function run({assertEqual}) {
    return [
        ['unit: the exit of an older sender that spells the app differently keeps the later badge', () => {
            const {watches, send, quit, shown} = badges();
            send(':1.1', 'application://app.desktop', 5);
            send(':1.2', 'application://app', 7);
            assertEqual(watches.size, 1, 'one watch for the one badge');
            quit(':1.1');
            assertEqual(shown('app.desktop'), 7, 'badge of the sender that still runs');
            quit(':1.2');
            assertEqual(shown('app.desktop'), 0, 'badge after its sender is gone');
            assertEqual(watches.size, 0, 'no watch left');
        }],
        ['unit: a badge is back after lock and unlock, until its app quits or clears it', () => {
            const {watches, send, quit, shown, lock, unlock} = badges();
            send(':1.1', 'application://chat.desktop', 5);
            send(':1.2', 'application://mail.desktop', 2);
            lock();
            assertEqual(watches.size, 0, 'no watch while locked');
            unlock();
            assertEqual(shown('chat.desktop'), 5, 'badge after unlock');
            send(':1.2', 'application://mail.desktop', 0);
            lock();
            unlock();
            assertEqual(shown('mail.desktop'), 0, 'a cleared badge stays cleared');
            assertEqual(watches.size, 1, 'one watch, for the badge that is left');
            // the bus reports a name without owner as soon as it is watched
            quit(':1.1');
            lock();
            unlock();
            assertEqual(shown('chat.desktop'), 0, 'the app quit');
            assertEqual(watches.size, 0, 'no watch left');
        }],
    ];
}
