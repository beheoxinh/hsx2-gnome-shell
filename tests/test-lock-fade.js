import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// The lock fade (lib/shieldFx.js) first paints the dialog at an invisible
// opacity, then fades it in. It used to start the fade at the second
// after-paint, which on several monitors was another monitor of the same
// first frame, with St's idle restyles of the shield still to come: the
// fade's first frames were those stalls. It must start only once every
// monitor has painted the warm-up and those idles have run, and each wait
// needs a cap the lock deadline covers, so a stalled session still locks.

function readText(relPath) {
    const file = Gio.File.new_for_path(GLib.get_current_dir() + '/' + relPath);
    const [ok, bytes] = file.load_contents(null);
    if (!ok)
        throw new Error(`Cannot read ${relPath}`);
    return new TextDecoder().decode(bytes);
}

// a top-level function's source, up to its closing brace
function body(src, head) {
    const start = src.indexOf(head);
    if (start === -1)
        throw new Error(`${head} not found`);
    return src.slice(start, src.indexOf('\n}\n', start) + 2);
}

export function run({assert, assertEqual}) {
    const src = readText('lib/shieldFx.js');
    const fade = body(src, 'function fadeInLockScreen(shield, params) {');
    const num = name => {
        const m = src.match(new RegExp(`const ${name} = (\\d+);`));
        assert(m, `${name} must be a number constant`);
        return Number(m[1]);
    };

    return [
        ['the lock fade starts once every monitor painted the warm-up and the idle restyles ran', () => {
            assert(/cancelWait = afterViewsPainted\(\(\) => \{\s*cancelWait = afterIdle\(\(\) => \{\s*cancelWait = null;\s*startFade\(\);/.test(fade),
                'fadeInLockScreen must wait for afterViewsPainted, then afterIdle, then start the fade');
            assert(!fade.includes('afterNextFrame('),
                'fadeInLockScreen must not count after-paints: the second one can be another monitor of the same frame');
            const views = body(src, 'function afterViewsPainted(cb, cap) {');
            assert(views.includes('global.stage.peek_stage_views()') && views.includes('views.delete(view)'),
                'afterViewsPainted must wait for each stage view by the after-paint view argument');
            assert(views.includes('GLib.timeout_add(GLib.PRIORITY_DEFAULT, cap'),
                'afterViewsPainted must give up after cap ms (a monitor that never paints)');
            assert(views.includes('return afterNextFrame(cb, cap)'),
                'afterViewsPainted must fall back to one frame when the stage views are unknown');
            const idle = body(src, 'function afterIdle(cb, cap) {');
            assert(idle.includes('GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE + 10'),
                'afterIdle must run just below the default idle priority, where St applies :first-child/:last-child');
            assert(idle.includes('GLib.timeout_add(GLib.PRIORITY_DEFAULT, cap'),
                'afterIdle must give up after cap ms (an idle that never ends)');
        }],

        ['an idle just below the default idle priority waits out every default idle, also those queued meanwhile', () => {
            const order = [];
            const loop = new GLib.MainLoop(null, false);
            GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                order.push('restyle');
                // a restyle that queues another (St re-queues child styles)
                GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    order.push('restyle-2');
                    return GLib.SOURCE_REMOVE;
                });
                return GLib.SOURCE_REMOVE;
            });
            GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE + 10, () => {
                order.push('fade');
                loop.quit();
                return GLib.SOURCE_REMOVE;
            });
            GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                order.push('other');
                return GLib.SOURCE_REMOVE;
            });
            const cap = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2000, () => {
                loop.quit();
                return GLib.SOURCE_REMOVE;
            });
            loop.run();
            GLib.source_remove(cap);
            assertEqual(order.join(','), 'restyle,other,restyle-2,fade', 'idle order');
        }],

        ['the lock deadline covers every wait of the fade, and the waits are long enough for three monitors', () => {
            const m = src.match(/const LOCK_DEADLINE = ([^;]+);/);
            assert(m && ['VIEWS_WAIT', 'IDLE_WAIT', 'LOCK_FADE_IN', 'GUARD_SLACK'].every(k => m[1].includes(k)),
                `LOCK_DEADLINE must add up every wait of the fade, got: ${m?.[1]}`);
            // the first lock after login painted its warm-up on the last of
            // three monitors 423 ms after it started (testbed, F3 cycle 1)
            assert(num('VIEWS_WAIT') >= 500, 'VIEWS_WAIT must outlast a cold three-monitor warm-up');
            assert(num('IDLE_WAIT') >= 50 && num('IDLE_WAIT') <= 300, 'IDLE_WAIT must be a short cap');
            const deadline = num('VIEWS_WAIT') + num('IDLE_WAIT') + num('LOCK_FADE_IN') + num('GUARD_SLACK');
            assert(deadline <= 2000, `the lock must be up within 2 s whatever happens, LOCK_DEADLINE is ${deadline} ms`);
            assert(fade.includes('GLib.timeout_add(GLib.PRIORITY_DEFAULT, LOCK_DEADLINE') && fade.includes('showLockScreenNow(shield, params)'),
                'the deadline must show the lock screen directly');
        }],

        ['an unlock or a new lock cancels the pending waits and drops the fade-start callbacks', () => {
            assert(/STATE\.lockCancel = \(\) => \{\s*guardId = removeSource\(guardId\);\s*cancelWait\?\.\(\);/.test(fade),
                'lockCancel must remove the guard and cancel the pending wait');
            const deactivate = body(src, 'function hookedContinueDeactivate(animate) {');
            assert(/clearLockCancel\(\);\s*STATE\.onFadeStart\.clear\(\);/.test(deactivate),
                'an unlock must cancel the lock fade and drop its fade-start callbacks');
            const activate = body(src, 'function hookedActivate(animate) {');
            assert(activate.includes('STATE.onFadeStart.clear()'),
                'a new lock must drop fade-start callbacks a previous lock never ran');
            const uninstall = body(src, 'export function uninstallShieldFx() {');
            assert(uninstall.includes('STATE.onFadeStart.clear()'), 'uninstalling must drop the callbacks');
        }],

        ['the rebuild a lock announced is forgotten once the suite is back with no unlock fade waiting', () => {
            // FF2 cycle 1 (testbed): the unlock fade failed and finished at
            // +57 ms, the shell enabled the suite at about +85 ms, and the flag
            // was still set ten seconds later.
            const ext = readText('extension.js');
            const enable = ext.slice(ext.indexOf('    enable() {'), ext.indexOf('    _startLoginBuild() {'));
            assert(/if \(!isUnlocking\(\)\)\s*setRebuildPending\(false\);/.test(enable),
                'enable() must clear rebuildPending when no unlock fade is running');
            assert(enable.indexOf('setRebuildPending(false)') < enable.indexOf('this._beginBuild()'),
                'the flag is cleared before an unlock build reports itself through _beginBuild()');
            const disable = ext.slice(ext.indexOf('    disable() {'), ext.indexOf('    _teardown() {'));
            assert(/if \(this\._isLockedState\(\)\)\s*setRebuildPending\(true\);/.test(disable),
                'a locked disable() must announce the rebuild');
            const begin = body(src, 'export function beginSuiteBuild() {');
            assert(begin.includes('STATE.rebuildPending = false') && begin.includes('STATE.unlock?.buildStarted()'),
                'a starting build must clear the flag and tell the waiting unlock fade');
        }],

        ['the fade-start callbacks run on every way the dialog comes up, each one guarded', () => {
            const start = fade.slice(fade.indexOf('const startFade = () => {'), fade.indexOf('let cancelWait'));
            assert((start.match(/runFadeStart\(\);/g) ?? []).length === 2,
                'startFade must run the callbacks both when it fades and when it finds the dialog already shown');
            assert(start.indexOf('runFadeStart();\n        group.ease({') !== -1,
                'the callbacks must run right before the fade starts, in the same turn');
            const now = body(src, 'function showLockScreenNow(shield, params) {');
            assert(now.includes('runFadeStart,'), 'the deadline fallback must run them');
            const reset = body(src, 'function hookedResetLockScreen(params) {');
            assert(reset.includes("steps('lock shown', runFadeStart, runCovered)"), 'a lock without fade must run them');
            const runAll = body(src, 'function runCallbacks(set, what) {');
            assert(runAll.includes('set.clear()') && runAll.includes('catch (e)') && runAll.includes('logError(e'),
                'each callback must run once and a throwing one must not stop the rest');
            assert(src.includes('export function onLockFadeStart(cb) {') && src.includes('return () => STATE.onFadeStart.delete(cb);'),
                'onLockFadeStart must return a cancel function');
        }],
    ];
}
