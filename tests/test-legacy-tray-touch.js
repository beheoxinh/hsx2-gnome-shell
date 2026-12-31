// Unit: exercise the legacy icon class without importing Shell or native Clutter.
import GLib from 'gi://GLib';

const dir = 'modules/alienware-topbar@hsx2coder/subsystems/appindicator';
const [, bytes] = GLib.file_get_contents(`${GLib.get_current_dir()}/${dir}/indicatorStatusIcon.js`);
const source = new TextDecoder().decode(bytes);
const start = source.indexOf('class IndicatorTrayIcon extends BaseStatusIcon');
const end = source.indexOf('\n});', start);
if (start < 0 || end < 0)
    throw new Error('Missing legacy tray class');

const EventType = {TOUCH_BEGIN: 1, TOUCH_UPDATE: 2, TOUCH_END: 3, TOUCH_CANCEL: 4, BUTTON_RELEASE: 5};

function tray({legacy = true, wayland = true, hasTypeGetter = legacy, hasMeta = true, hasSetters = true} = {}) {
    const clicks = [], timers = [], warnings = [];
    class BaseStatusIcon {
        _icon = {click: event => clicks.push(event.button)};
        add_style_pseudo_class(name) { if (name === 'active') this.active = true; }
        remove_style_pseudo_class(name) { if (name === 'active') this.active = false; }
        vfunc_leave_event() { return false; }
        _onDestroy() {}
    }
    class TimeoutPromise {
        constructor() {
            const timer = new Promise((resolve, reject) => {
                this.fire = resolve;
                this.cancel = () => reject({matches: () => true});
            });
            this.then = timer.then.bind(timer);
            timers.push(this);
        }
    }
    const Event = legacy ? {new: () => hasSetters ? {
        set_button(button) { this.button = button; },
        set_time() {}, set_flags() {}, set_stage() {}, set_source() {}, set_coords() {}, set_state() {},
    } : {}} : {};
    const deps = {
        BaseStatusIcon, Meta: hasMeta ? {is_wayland_compositor: () => wayland} : {},
        Clutter: {Event, EventType, EVENT_PROPAGATE: false, BUTTON_PRIMARY: 1, BUTTON_SECONDARY: 3},
        AppDisplay: {MENU_POPUP_TIMEOUT: 600}, PromiseUtils: {TimeoutPromise},
        Gio: {IOErrorEnum: {CANCELLED: 1}}, global: {stage: {}},
        Util: {Logger: {warn: message => warnings.push(message), debug() {}}},
    };
    const Icon = new Function(...Object.keys(deps), `return ${source.slice(start, end)}\n}`)(...Object.values(deps));
    const actor = new Icon();
    function touch(type, slot = 0) {
        return actor.vfunc_touch_event({
            ...(hasTypeGetter ? {get_type: () => type} : {type: () => type}),
            get_event_sequence: () => ({get_slot: () => slot}),
            get_time: () => 10, get_flags: () => 0, get_source: () => actor,
            get_coords: () => [4, 6], get_state: () => 0,
        });
    }
    async function flush() {
        for (const timer of timers)
            timer.fire();
        await Promise.resolve();
        await Promise.resolve();
        if (warnings.length)
            throw new Error(warnings.join(', '));
    }
    return {actor, touch, clicks, flush};
}

export function run({assert, assertEqual}) {
    const {TOUCH_BEGIN, TOUCH_UPDATE, TOUCH_CANCEL, TOUCH_END} = EventType;
    return [
        ['unit: Mutter 18 without Event.new propagates touch and never synthesizes clicks', async () => {
            const {actor, touch, clicks, flush} = tray({legacy: false});
            for (const type of [TOUCH_BEGIN, TOUCH_UPDATE, TOUCH_END, TOUCH_BEGIN, TOUCH_CANCEL])
                assertEqual(touch(type), false, 'propagate the original event');
            await flush();
            assert(!actor.active);
            assertEqual(clicks.length, 0);
        }],
        ['unit: missing Event.new alone must not throw or consume the tap', async () => {
            const {touch, clicks, flush} = tray({legacy: false, hasTypeGetter: true});
            assertEqual(touch(TOUCH_BEGIN), false);
            assertEqual(touch(TOUCH_END), false);
            await flush();
            assertEqual(clicks.length, 0);
        }],
        ...[
            ['Meta.is_wayland_compositor', {hasMeta: false}],
            ['Clutter event setters', {hasSetters: false}],
        ].map(([missing, options]) => [`unit: missing ${missing} leaves tap and hold to Shell`, async () => {
            const {actor, touch, clicks, flush} = tray(options);
            for (const type of [TOUCH_BEGIN, TOUCH_UPDATE, TOUCH_END, TOUCH_BEGIN])
                assertEqual(touch(type), false, 'propagate touch');
            assert(!actor.active, 'unsupported gesture must not show a press');
            await flush();
            assertEqual(clicks.length, 0, 'no synthetic click, including after the hold deadline');
        }]),
        ['unit: X11 lets the emulated pointer handle touch', async () => {
            const {actor, touch, clicks, flush} = tray({wayland: false});
            assertEqual(touch(TOUCH_BEGIN), false);
            assertEqual(touch(TOUCH_END), false);
            await flush();
            assert(!actor.active);
            assertEqual(clicks.length, 0);
        }],
        ['unit: slot zero retains its press while a second finger comes and goes', async () => {
            const {touch, clicks, flush} = tray();
            touch(TOUCH_BEGIN, 0);
            touch(TOUCH_BEGIN, 1);
            touch(TOUCH_END, 1);
            assertEqual(clicks.length, 0, 'other slot cannot click');
            touch(TOUCH_END, 0);
            await flush();
            assertEqual(clicks.join(','), '1', 'one primary click and no delayed secondary');
        }],
        ...['cancel', 'leave'].map(reason => [`unit: ${reason} clears the press and permits a fresh tap`, async () => {
            const {actor, touch, clicks, flush} = tray();
            touch(TOUCH_BEGIN, 2);
            if (reason === 'leave')
                actor.vfunc_leave_event({});
            else
                touch(TOUCH_CANCEL, 2);
            await flush();
            assertEqual(clicks.length, 0, 'cancelled hold cannot click');
            assert(!actor.active, 'released active styling');
            touch(TOUCH_BEGIN, 0);
            touch(TOUCH_END, 0);
            await flush();
            assertEqual(clicks.join(','), '1', 'fresh tap is independent of the old slot');
        }]),
        ['unit: a completed long press emits exactly one secondary click', async () => {
            const {touch, clicks, flush} = tray();
            touch(TOUCH_BEGIN);
            await flush();
            touch(TOUCH_END);
            assertEqual(clicks.join(','), '3');
        }],
    ];
}
