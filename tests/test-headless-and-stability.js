import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {isHeadlessSession} from '../lib/headless.js';
import {guardClass, passThrough} from '../lib/guard.js';

function readText(relPath) {
    const file = Gio.File.new_for_path(`${GLib.get_current_dir()}/${relPath}`);
    const [, bytes] = file.load_contents(null);
    return new TextDecoder().decode(bytes);
}

export function run({assert}) {
    const cases = [];

    cases.push([
        'isHeadlessSession dynamically switches between Meta-* RDP and physical monitors',
        () => {
            const hadGlobal = Object.hasOwn(globalThis, 'global');
            const prevGlobal = globalThis.global;
            let connectors = ['Meta-0'];

            globalThis.global = {
                backend: {
                    get_monitor_manager: () => ({
                        get_monitors: () => connectors.map(c => ({get_connector: () => c})),
                    }),
                },
            };

            try {
                assert(isHeadlessSession() === true, 'Meta-0 alone should be headless');
                connectors = ['HDMI-1'];
                assert(isHeadlessSession() === false, 'HDMI-1 should immediately switch to non-headless');
                connectors = ['Meta-0'];
                assert(isHeadlessSession() === true, 'switching back to Meta-0 should be headless again');
            } finally {
                if (hadGlobal)
                    globalThis.global = prevGlobal;
                else
                    delete globalThis.global;
            }
        },
    ]);

    cases.push([
        'DING fileItemMenu uses let chooser and destroys dialog on response',
        () => {
            const src = readText('modules/alienware-desktop-enable-gnome@hsx2coder/app/fileItemMenu.js');
            assert(src.includes('let chooser = Gtk.AppChooserDialog.new_for_content_type('),
                'chooser must be declared with let');
            assert(src.includes('chooser.destroy();'),
                'chooser dialog must be destroyed on response');
        },
    ]);

    cases.push([
        'PanelManager preserves _desktopIconsUsableArea across reset()',
        () => {
            const src = readText('modules/alienware-dash-to-panel@hsx2coder/panelManager.js');
            const disableIdx = src.indexOf('disable(reset) {');
            const resetReturnIdx = src.indexOf('if (reset) return', disableIdx);
            const destroyUsableIdx = src.indexOf('this._desktopIconsUsableArea?.destroy()', disableIdx);
            assert(disableIdx >= 0 && resetReturnIdx > disableIdx, 'disable(reset) must have early reset return');
            assert(destroyUsableIdx > resetReturnIdx,
                '_desktopIconsUsableArea.destroy() must run only after if (reset) return');
        },
    ]);

    cases.push([
        'stylesheets do not use comma-separated box-shadow unsupported by St',
        () => {
            for (const cssPath of [
                'suite.css',
                'modules/alienware-topbar@hsx2coder/stylesheet.css',
                'modules/alienware-dash-to-panel@hsx2coder/stylesheet.css',
                'modules/alienware-advanced-alt-tab@hsx2coder/stylesheet.css',
            ]) {
                const css = readText(cssPath);
                const multiShadow = /box-shadow\s*:[^;{}]*rgba?\([^)]*\)\s*,/;
                assert(!multiShadow.test(css), `${cssPath} must not contain comma-separated box-shadow`);
            }
        },
    ]);

    cases.push([
        'passThrough propagates remote Gio.DBusError past guard.js to async callers',
        async () => {
            class ProxyStub {
                async refreshProperty() {
                    const err = Gio.DBusError.new_for_dbus_error(
                        'org.freedesktop.DBus.Error.Failed',
                        'error occurred in Get'
                    );
                    throw passThrough(err);
                }
            }
            guardClass(ProxyStub, 'ProxyStub');
            const stub = new ProxyStub();
            let caught = null;
            try {
                await stub.refreshProperty();
            } catch (e) {
                caught = e;
            }
            assert(caught instanceof GLib.Error, 'remote D-Bus error must reach caller');
            assert(Gio.DBusError.is_remote_error(caught), 'error must preserve remote D-Bus classification');
        },
    ]);

    cases.push([
        'AppIndicatorProxy refreshProperty and refreshAllProperties use passThrough',
        () => {
            const src = readText('modules/alienware-topbar@hsx2coder/subsystems/appindicator/appIndicator.js');
            const refreshAll = src.slice(
                src.indexOf('async refreshAllProperties() {'),
                src.indexOf('async refreshProperty(')
            );
            const refreshOne = src.slice(
                src.indexOf('async refreshProperty('),
                src.indexOf('async _queuePropertyUpdate(')
            );
            assert(refreshAll.includes('throw passThrough(e);'),
                'refreshAllProperties must rethrow with passThrough(e)');
            assert(refreshOne.includes('throw passThrough(e);'),
                'refreshProperty must rethrow with passThrough(e)');
        },
    ]);

    cases.push([
        'workspacesBoxLayout hides primary workspace for zero appGridHeight and restores cleanly',
        () => {
            const layoutSrc = readText('lib/workspacesBoxLayout.js');
            const apiSrc = readText('modules/alienware-gnome-customizer-manager@hsx2coder/lib/API.js');
            assert(layoutSrc.includes('MIN_APP_GRID_HEIGHT'),
                'workspacesBoxLayout must clamp non-positive appGridHeight to prevent 0/0 NaN in fitAllBox');
            assert(layoutSrc.includes('APP_GRID_HIDE_THRESHOLD'),
                'workspacesBoxLayout must guard APP_GRID zero-height transition threshold');
            assert(layoutSrc.includes('stateAdj.disconnect(stateAdjId)'),
                'uninstall must disconnect stateAdjustment notify::value');
            assert(apiSrc.includes('syncWorkspacesBoxPatch()'),
                'GCM API must re-sync primary workspace visibility when appGridHeight changes');
        },
    ]);

    cases.push([
        'DING does not relaunch or read disposed panelBox while shell is closing',
        () => {
            const extSrc = readText('modules/alienware-desktop-enable-gnome@hsx2coder/extension.js');
            const vaSrc = readText('modules/alienware-desktop-enable-gnome@hsx2coder/visibleArea.js');
            const relaunch = extSrc.slice(
                extSrc.indexOf('doRelaunch(reloadTime) {'),
                extSrc.indexOf('launchDesktop() {')
            );
            const launch = extSrc.slice(
                extSrc.indexOf('launchDesktop() {'),
                extSrc.indexOf('_watchDesktopProcess(proc) {')
            );
            const watch = extSrc.slice(
                extSrc.indexOf('_watchDesktopProcess(proc) {'),
                extSrc.indexOf('class LaunchSubprocess')
            );
            assert(relaunch.includes('!isShellClosing()') && relaunch.includes('isShellClosing()'),
                'doRelaunch must check isShellClosing() before scheduling and inside timeout');
            assert(launch.includes('if (isShellClosing())'),
                'launchDesktop must abort immediately when shell is closing');
            assert(watch.includes('isShellClosing()'),
                '_watchDesktopProcess must not respawn helper when shell is closing');
            assert(vaSrc.includes('isShellClosing()'),
                'VisibleArea.getMonitorGeometry must guard Main.layoutManager.panelBox with isShellClosing()');
        },
    ]);

    cases.push([
        'GTK helper subprocesses and portal-picker force-gtk avoid login portal deadlock',
        () => {
            const dingSrc = readText('modules/alienware-desktop-enable-gnome@hsx2coder/extension.js');
            const launchClass = dingSrc.slice(dingSrc.indexOf('class LaunchSubprocess'));
            assert(launchClass.includes("setenv('GTK_USE_PORTAL', '0', true)") &&
                launchClass.includes("setenv('GDK_DEBUG', 'no-portals', true)"),
                'DING LaunchSubprocess must disable GTK portals so login never hits 3s watchdog loop');

            const hubSrc = readText('lib/liveWallpaper/hub.js');
            const ensureProc = hubSrc.slice(
                hubSrc.indexOf('_ensureProcess() {'),
                hubSrc.indexOf('_read(stream, cancellable) {')
            );
            assert(ensureProc.includes("setenv('GTK_USE_PORTAL', '0', true)") &&
                ensureProc.includes("setenv('GDK_DEBUG', 'no-portals', true)"),
                'LiveWallpaperHub._ensureProcess must disable GTK portals on renderer');

            const ctlSrc = readText('tools/portal-picker/picker-ctl.sh');
            assert(ctlSrc.includes('org.gnome.Settings.GlobalShortcutsProvider'),
                'picker-ctl.sh must exempt org.gnome.Settings.GlobalShortcutsProvider when force-gtk is on');
            assert(ctlSrc.includes('DBUS_EXEMPTS') && ctlSrc.includes('force_gtk_off'),
                'picker-ctl.sh must manage and clean up D-Bus service exemptions');
        },
    ]);

    cases.push([
        'FocusGlow dresses before stage insertion and GlowFrame allocates children before dress',
        () => {
            const glowFrameSrc = readText('modules/alienware-advanced-alt-tab@hsx2coder/src/windowFx/glowFrame.js');
            const allocBody = glowFrameSrc.slice(glowFrameSrc.indexOf('vfunc_allocate(box) {'));
            const beforeSides = allocBody.slice(0, allocBody.indexOf('return;'));
            assert(beforeSides.includes('this._corners') && beforeSides.includes('this._edges') &&
                beforeSides.includes('.allocate('),
                'GlowFrame.vfunc_allocate must allocate corner and edge actors even before dress()');

            const focusGlowSrc = readText('modules/alienware-advanced-alt-tab@hsx2coder/src/windowFx/focusGlow.js');
            const followBody = focusGlowSrc.slice(
                focusGlowSrc.indexOf('_follow(actor) {'),
                focusGlowSrc.indexOf('_light(follower) {')
            );
            const dressIdx = followBody.indexOf('this._dressFollower(follower)');
            const insertIdx = followBody.indexOf('insert_child_above(follower, actor)');
            assert(dressIdx > 0 && insertIdx > dressIdx,
                'FocusGlow._follow must dress the follower before inserting it into the stage');
        },
    ]);

    cases.push([
        'LiveWallpaperHub writes stdin asynchronously and renderer avoids 1ms GIF polling',
        () => {
            const hubSrc = readText('lib/liveWallpaper/hub.js');
            const sendBody = hubSrc.slice(
                hubSrc.indexOf('_send(message) {'),
                hubSrc.indexOf('_publishStatus() {')
            );
            assert(!sendBody.includes('write_all('),
                'LiveWallpaperHub._send must not use synchronous write_all on the shell main thread');
            assert(sendBody.includes('write_bytes_async(') && sendBody.includes('WRITE_TIMEOUT_MS'),
                'LiveWallpaperHub._send must use write_bytes_async with a stall watchdog');

            const rendererSrc = readText('lib/liveWallpaper/renderer.js');
            assert(!rendererSrc.includes('GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1,'),
                'LiveWallpaper renderer must not spin a 1ms polling loop for GIF decoding');
            assert(rendererSrc.includes('_gifSizes') && rendererSrc.includes('stopTranscoder()'),
                'LiveWallpaper renderer must cache gifSize and stop active transcoder on exit');
        },
    ]);

    cases.push([
        'Custom Picker defers Adw/GTK init until first dialog and DING empties trash asynchronously',
        () => {
            const pickerSrc = readText('tools/portal-picker/picker.js');
            assert(!pickerSrc.includes("import Adw from 'gi://Adw"),
                'portal-picker/picker.js must lazy-import Adw so login D-Bus probe does not pin ~190 MB RSS');
            assert(pickerSrc.includes('ensureUi()') && pickerSrc.includes('System.gc()'),
                'portal-picker/picker.js must lazy-load UI on first dialog and GC after dialog close');

            const dmSrc = readText('modules/alienware-desktop-enable-gnome@hsx2coder/app/desktopManager.js');
            const trashBody = dmSrc.slice(
                dmSrc.indexOf('_emptyTrashWithCard() {'),
                dmSrc.indexOf('const progressItem = this.fileProgress.addOperation(\n            `emptytrash_')
            );
            assert(!trashBody.includes('enumerate_children(') && trashBody.includes('enumerate_children_async('),
                'DING _emptyTrashWithCard must enumerate trash:/// asynchronously');
        },
    ]);

    return cases;
}
