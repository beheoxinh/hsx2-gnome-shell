// Unit: a notification blocked by a hook (rate limit, filter) is dropped after
// the call, with its source when that has nothing else; one already shown stays.
import GLib from 'gi://GLib';

const path = 'modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/' +
    'notification-configurator/managers/source/manager.js';
const source = new TextDecoder().decode(GLib.file_get_contents(path)[1]);
const body = source.replace(/^import .*$/gm, '').replace(/^export /gm, '');
const processing = new TextDecoder().decode(GLib.file_get_contents(path.replace('manager.js', 'processing.js'))[1])
    .replace(/^import .*$/gm, '').replace(/^export /gm, '');

const EXPIRED = 1;
const REPLACED = 4;

function world() {
    const tray = new Set();
    const timers = new Map();
    let nextId = 1, now = 0;
    const arm = (delay, fn) => { timers.set(nextId, {due: now + delay, fn}); return nextId++; };

    class Notification {
        constructor(properties = {}) {
            this.handlers = [];
            this.destroyed = [];
            this.acknowledged = false;
            this.title = 'title';
            Object.assign(this, properties);
        }

        connect(signal, handler) {
            if (signal === 'destroy')
                this.handlers.push(handler);
        }

        destroy(reason) {
            this.destroyed.push(reason);
            this.handlers.forEach(handler => handler(this, reason));
        }
    }

    class Source {
        constructor() {
            this.notifications = [];
            this.destroyed = [];
            this.title = 'app';
            tray.add(this);
        }

        addNotification() {}
        countUpdated() {}
        emit() {}

        _onNotificationDestroy(notification) {
            this.notifications.splice(this.notifications.indexOf(notification), 1);
            // the tray drops the banner of a removed notification at once
            if (messageTray._notification === notification)
                messageTray._notification = null;
        }

        destroy(reason) {
            this._inDestruction = true;
            this.destroyed.push(reason);
            tray.delete(this);
        }
    }

    // what the notification daemon and window attention use
    class DaemonSource extends Source {}

    // GtkNotificationDaemonAppSource: the same id destroys the old one first
    class GtkSource extends DaemonSource {
        byId = {};

        addNotification(notification) {
            this.byId[notification.id]?.destroy(REPLACED);
            notification.connect('destroy', () => delete this.byId[notification.id]);
            this.byId[notification.id] = notification;
            super.addNotification(notification);
        }
    }

    const messageTray = {contains: s => tray.has(s), _notification: null};

    const original = Source.prototype.addNotification;
    class InjectionManager {
        overrideMethod(prototype, name, factory) { prototype[name] = factory(prototype[name]); }
        clear() { Source.prototype.addNotification = original; }
    }

    const deps = {
        InjectionManager,
        Source,
        NotificationDestroyedReason: {EXPIRED, REPLACED},
        NOTIFICATIONS_PER_SOURCE_DEFAULT: 3,
        Main: {messageTray},
        GLib: {
            PRIORITY_DEFAULT: 0,
            SOURCE_REMOVE: false,
            idle_add: (_priority, fn) => arm(0, fn),
            timeout_add: (_priority, delay, fn) => arm(delay, fn),
            source_remove: id => timers.delete(id),
        },
    };
    const {SourceManager} = new Function(...Object.keys(deps), `${body}\nreturn {SourceManager};`)(
        ...Object.values(deps));

    const w = {blocking: false, tray, timers, Notification, Source: DaemonSource, ShellSource: Source};
    const start = () => {
        w.manager = new SourceManager({getConfigurationFor: () => ({enabled: false})});
        w.manager.registerAddNotificationHook((_add, _notification, context) => {
            if (w.blocking)
                context.block();
        });
        w.manager.enable();
    };
    start();
    // lock and unlock: the extension is disabled and enabled again
    w.relock = () => {
        w.manager.disable();
        start();
    };
    Object.assign(w, {GtkSource, messageTray, filtered: new Set()});
    // the rate limit and filter hook as shipped, with a 5 s window
    w.limit = (action = 'close') => {
        const ProcessingAdapter = new Function('MessageTray', 'Date', `${processing}\nreturn ProcessingAdapter;`)(
            {Source}, {now: () => 1000000 + now});
        new ProcessingAdapter({
            getConfigurationFor: () => ({
                enabled: true,
                rateLimiting: {enabled: true, notificationThreshold: 5000, action},
            }),
            getFilterFor: (_source, title) => w.filtered.has(title) ? 'close' : null,
        }).register(w.manager);
    };
    // a daemon's new notification; says whether it got into the list
    w.post = (src, properties) => {
        const notification = new Notification({source: src, ...properties});
        src.addNotification(notification);
        notification.listed = src.notifications.includes(notification);
        return notification;
    };
    // the sender calls; `blocked` is what the rate limit says this time
    w.send = (src, notification, blocked) => {
        w.blocking = blocked;
        src.addNotification(notification);
    };
    w.advance = ms => {
        now += ms;
        for (const [id, timer] of [...timers]) {
            if (timer.due <= now && timers.delete(id))
                timer.fn();
        }
    };
    w.runTimers = () => w.advance(1000);
    return w;
}

export function run({assertEqual: eq}) {
    return [
        ['unit: blocked notifications and their empty source go after the delay, each on its own timer', () => {
            const w = world();
            const src = new w.Source();
            const first = new w.Notification(), second = new w.Notification();
            w.send(src, first, true);
            w.advance(100);
            w.send(src, second, true);
            w.advance(99);
            eq(first.destroyed.length + second.destroyed.length + src.destroyed.length, 0,
                'nothing destroyed before the delay');
            eq(w.timers.size, 2, 'one timer each');
            w.advance(1);
            eq(`${first.destroyed}|${second.destroyed}`, `${EXPIRED}|`,
                'the first timer leaves the second one');
            eq(src.destroyed.length, 0, 'the source stays while one waits');
            w.advance(100);
            eq(`${first.destroyed}|${second.destroyed}|${src.destroyed}`, `${EXPIRED}|${EXPIRED}|${EXPIRED}`,
                'destroyed once each');
        }],
        ['unit: one accepted after the first timer of a burst keeps its source', () => {
            const w = world();
            const src = new w.Source();
            const first = new w.Notification(), updated = new w.Notification();
            w.send(src, first, true);
            w.advance(100);
            w.send(src, updated, true);
            w.advance(100);
            eq(src.destroyed.length, 0, 'the source is there for the update');
            w.send(src, updated, false);
            w.runTimers();
            eq(updated.destroyed.length + src.destroyed.length, 0, 'both stay');
        }],
        ['unit: a notification blocked twice is destroyed once, not before the delay', () => {
            const w = world();
            const src = new w.Source();
            const updated = new w.Notification();
            w.send(src, updated, true);
            w.advance(100);
            eq(updated.destroyed.length, 0, 'still there');
            w.send(src, updated, true);
            w.runTimers();
            eq(`${updated.destroyed}|${src.destroyed}`, `${EXPIRED}|${EXPIRED}`, 'once each');
        }],
        ['unit: an accepted notification updated while blocked stays', () => {
            const w = world();
            const src = new w.Source();
            const shown = new w.Notification();
            w.send(src, shown, false);
            w.send(src, shown, true);
            w.runTimers();
            eq(shown.destroyed.length, 0, 'the notification');
            eq(src.destroyed.length, 0, 'its source');
        }],
        ['unit: a source with an accepted and a blocked notification keeps the accepted one', () => {
            const w = world();
            const src = new w.Source();
            const shown = new w.Notification(), dropped = new w.Notification();
            w.send(src, shown, false);
            w.send(src, dropped, true);
            w.runTimers();
            eq(dropped.destroyed.length, 1, 'blocked one destroyed');
            eq(shown.destroyed.length + src.destroyed.length, 0, 'accepted one and source kept');
        }],
        ['unit: one destroyed by someone else before its timer is not destroyed again', () => {
            const w = world();
            const src = new w.Source();
            const gone = new w.Notification();
            w.send(src, gone, true);
            gone.destroy(2);
            w.runTimers();
            eq(gone.destroyed.join(), '2', 'destroyed by the other only');
            eq(src.destroyed.join(), `${EXPIRED}`, 'its empty source goes');
        }],
        ['unit: a source destroyed by someone else before its timer is not destroyed again', () => {
            const w = world();
            const src = new w.Source();
            const pending = new w.Notification();
            w.send(src, pending, true);
            src.destroy(2);
            w.runTimers();
            eq(src.destroyed.join(), '2', 'destroyed by the other only');
            eq(pending.destroyed.length, 1, 'its pending notification still goes');
        }],
        ['unit: one accepted before its timer stays', () => {
            const w = world();
            const src = new w.Source();
            const changed = new w.Notification();
            w.send(src, changed, true);
            w.send(src, changed, false);
            w.runTimers();
            eq(changed.destroyed.length + src.destroyed.length, 0, 'kept');
        }],
        ['unit: disable() drops the pending ones at once and leaves no timer', () => {
            const w = world();
            const src = new w.Source();
            const pending = new w.Notification(), other = new w.Notification();
            w.send(src, pending, true);
            w.send(src, other, true);
            eq(w.timers.size, 2, 'one timer each');
            w.manager.disable();
            w.manager.disable();
            eq(`${pending.destroyed}|${other.destroyed}`, `${EXPIRED}|${EXPIRED}`, 'destroyed once each');
            eq(src.destroyed.length, 1, 'with their source');
            eq(w.timers.size, 0, 'no timer');
        }],
        ['unit: a blocked notification of the Shell itself and its source are left alone', () => {
            const w = world();
            const src = new w.ShellSource();
            const prompt = new w.Notification();
            w.send(src, prompt, true);
            eq(w.timers.size, 0, 'no timer');
            w.runTimers();
            eq(prompt.destroyed.length, 0, 'its maker still holds it');
            eq(src.destroyed.length, 0, 'and its source');
        }],
        ['unit: an empty source the tray does not list is destroyed once', () => {
            const w = world();
            const src = new w.Source();
            w.tray.delete(src);
            w.send(src, new w.Notification(), true);
            w.runTimers();
            w.manager.disable();
            eq(src.destroyed.join(), `${EXPIRED}`, 'destroyed');
        }],
        ['unit: the rate limit leaves a plain Source alone and it starts no window', () => {
            for (const action of ['close', 'hide']) {
                const w = world();
                w.limit(action);
                const plain = new w.ShellSource();
                const first = w.post(plain), second = w.post(plain);
                eq(`${first.listed}|${second.listed}|${second.acknowledged}`, 'true|true|false', action);
                const other = w.post(new w.Source());
                eq(`${other.listed}|${other.acknowledged}`, 'true|false', `${action}: same title, no window`);
            }
        }],
        ['unit: a close filter still blocks a plain Source', () => {
            const w = world();
            w.limit();
            w.filtered.add('spam');
            eq(w.post(new w.ShellSource(), {title: 'spam'}).listed, false, 'blocked');
        }],
        ['unit: a GTK update of a shown notification inside the window stays, with the new content', () => {
            const w = world();
            w.limit();
            const src = new w.GtkSource();
            const old = w.post(src, {id: 'a', title: 'old'});
            w.advance(1000);
            const update = w.post(src, {id: 'a', title: 'new'});
            w.runTimers();
            eq(old.destroyed.join(), `${REPLACED}`, 'the old one is replaced');
            eq(src.notifications.map(n => n.title).join(), 'new', 'the list');
            eq(update.destroyed.length, 0, 'not dropped');
        }],
        ['unit: the banner of an update shows only if the old one was unseen or still on screen', () => {
            for (const [action, seen, onScreen, quiet] of [
                ['close', false, false, false], ['hide', false, false, false],
                ['close', true, true, false], ['close', true, false, true],
            ]) {
                const w = world();
                w.limit(action);
                const src = new w.GtkSource();
                const old = w.post(src, {id: 'a'});
                old.acknowledged = seen;
                w.messageTray._notification = onScreen ? old : null;
                const update = w.post(src, {id: 'a'});
                eq(update.acknowledged, quiet, `${action} seen=${seen} onScreen=${onScreen}`);
            }
        }],
        ['unit: an update of a blocked one and a second id are still limited', () => {
            const w = world();
            w.limit();
            const src = new w.GtkSource();
            w.post(src, {id: 'x'});
            eq(w.post(src, {id: 'a'}).listed, false, 'second id');
            eq(w.post(src, {id: 'a'}).listed, false, 'update of the blocked one');
        }],
        ['unit: a replacement counts for that call and that id only', () => {
            const w = world();
            w.limit();
            const src = new w.GtkSource();
            const old = w.post(src, {id: 'a'});
            eq(w.post(src, {id: 'a'}).listed, true, 'the update');
            eq(w.post(src, {id: 'b'}).listed, false, 'another id afterwards');
            eq(old.destroyed.join(), `${REPLACED}`, 'replaced');
            src.notifications[0].destroy(REPLACED);
            eq(w.post(src, {id: 'c'}).listed, false, 'another id right after a replacement');
            eq(w.post(src, {id: 'a'}).listed, false, 'the note is gone by now');
        }],
        ['unit: an update does not start or restart the window', () => {
            for (const wait of [4000, 6000]) {
                const w = world();
                w.limit();
                const src = new w.GtkSource();
                w.post(src, {id: 'a'});
                w.advance(wait);
                eq(w.post(src, {id: 'a'}).listed, true, 'the update');
                w.advance(Math.max(0, 5500 - wait));
                eq(w.post(src, {id: 'b'}).listed, true, `a new one after an update at ${wait} ms`);
            }
        }],
        ['unit: an update of one shown before a lock is still an update', () => {
            const w = world();
            w.limit();
            const src = new w.GtkSource();
            w.post(src, {id: 'a'});
            w.relock();
            w.limit();
            w.post(src, {id: 'b'});
            eq(w.post(src, {id: 'a'}).listed, true, 'the update');
        }],
        ['unit: a close filter still blocks an update', () => {
            const w = world();
            w.limit();
            w.filtered.add('spam');
            const src = new w.GtkSource();
            w.post(src, {id: 'a'});
            eq(w.post(src, {id: 'a', title: 'spam'}).listed, false, 'blocked');
        }],
    ];
}
