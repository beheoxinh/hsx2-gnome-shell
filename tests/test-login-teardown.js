import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// Regressions found while tracing the cold-login stutter:
//  - Taskbar.destroy() tears the IconAnimator down before its icons; each
//    TaskbarAppIcon._onDestroy() then threw in removeAnimation() and skipped
//    its handler cleanup, leaking every icon's global handlers per lock.
//  - DING enabled with the Overview already up kept _enableRefresh true and
//    closed GNOME's startup Overview via Main.activateWindow().
//  - The suite hid the startup Overview on startup-complete and started the
//    module build in the same frame, under the close animation.

function readText(relPath) {
    const file = Gio.File.new_for_path(GLib.get_current_dir() + '/' + relPath);
    const [ok, bytes] = file.load_contents(null);
    if (!ok)
        throw new Error(`Cannot read ${relPath}`);
    return new TextDecoder().decode(bytes);
}

function sliceMethod(src, startSig, endSig) {
    const start = src.indexOf(startSig);
    if (start === -1)
        throw new Error(`Signature not found: ${startSig}`);
    const end = src.indexOf(endSig, start + startSig.length);
    if (end === -1)
        throw new Error(`End signature not found: ${endSig}`);
    return src.slice(start, end);
}

export function run({assert}) {
    const aiSrc = readText('modules/alienware-dash-to-panel@hsx2coder/appIcons.js');
    const pmSrc = readText('modules/alienware-dash-to-panel@hsx2coder/panelManager.js');
    const exSrc = readText('modules/alienware-desktop-enable-gnome@hsx2coder/emulateX11WindowType.js');
    const suiteSrc = readText('extension.js');

    return [
        ['TaskbarAppIcon._onDestroy drops its global handlers before anything that can throw', () => {
            const body = sliceMethod(aiSrc, '    _onDestroy() {', '    onWindowsChanged() {');
            const sig = body.indexOf('this._signalsHandler.destroy()');
            const tmo = body.indexOf('this._timeoutsHandler.destroy()');
            assert(sig !== -1 && tmo !== -1, '_onDestroy destroys both handlers');
            for (const later of ['super._onDestroy()', 'removeAnimation(', 'intellihide']) {
                const at = body.indexOf(later);
                assert(at !== -1 && sig < at && tmo < at,
                    `handlers are destroyed before ${later}`);
            }
        }],
        ['IconAnimator add/removeAnimation are no-ops once destroyed', () => {
            const remove = sliceMethod(pmSrc, '  removeAnimation(target, name) {', '\n  }\n');
            assert(/this\._animations\?\.\[name\]/.test(remove) && remove.includes('if (!pairs) return'),
                'removeAnimation tolerates _animations === null');
            const add = sliceMethod(pmSrc, '  addAnimation(target, name) {', '  removeAnimation(');
            assert(add.includes('if (!this._animations) return'),
                'addAnimation tolerates _animations === null');
        }],
        ['DING window emulation starts suppressed when the Overview is already up', () => {
            const enable = sliceMethod(exSrc, '    enable() {', '    disable() {');
            assert(enable.includes('this._enableRefresh = !Main.overview.visibleTarget'),
                'enable() seeds _enableRefresh from the Overview state');
        }],
        ['suite login build waits for the startup Overview to finish closing', () => {
            assert(suiteSrc.includes("Main.overview.connect('hidden'"),
                'build is chained on the Overview hidden signal');
            const onComplete = sliceMethod(suiteSrc, "connect('startup-complete'", '            return;\n        }');
            assert(onComplete.includes('this._startLoginBuildAfterOverview()'),
                'startup-complete defers the build while the Overview animates out');
            const disable = sliceMethod(suiteSrc, '    disable() {', '\n    }\n');
            assert(disable.includes('this._stopWaitingForOverview()'),
                'disable() drops the pending Overview wait');
        }],
    ];
}
