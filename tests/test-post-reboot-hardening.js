// Regression tests for post-reboot log, memory, and stability hardening:
// - liveWallpaper RAM budget (COPY_WORTH_BYTES, CACHE_BYTES, 128 KB mmap threshold, VideoPlayer cleanup)
// - unmanaging window focus guards (liveWallpaper/hub.js, emulateX11WindowType.js)
// - system-monitor MountsMonitor listener cleanup, Graph actor-destroy guards, slotReadout BEFORE_REDRAW
// - clipboard C-side destroy signal handling
// - notification-configurator bannerBin destroy & isShellClosing guards
// - audio visualizer panelBox destroy & async UPower guard
// - portal-picker idle exit after GTK4/Adwaita init
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

function readText(relPath) {
    const file = Gio.File.new_for_path(`${GLib.get_current_dir()}/${relPath}`);
    const [ok, bytes] = file.load_contents(null);
    if (!ok)
        throw new Error(`Cannot read ${relPath}`);
    return new TextDecoder().decode(bytes);
}

export function run({assert}) {
    const rendererSrc = readText('lib/liveWallpaper/renderer.js');
    const hubSrc = readText('lib/liveWallpaper/hub.js');
    const emulateSrc = readText('modules/alienware-desktop-enable-gnome@hsx2coder/emulateX11WindowType.js');
    const sysmonSrc = readText('modules/alienware-topbar@hsx2coder/subsystems/system-monitor/extension.js');
    const clipboardSrc = readText('modules/alienware-topbar@hsx2coder/subsystems/widgets/clipboard/extension.js');
    const notifSrc = readText('modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/notification-configurator/shell/notifications.js');
    const visSrc = readText('modules/alienware-dash-to-panel@hsx2coder/visualizer/controller.js');
    const pickerSrc = readText('tools/portal-picker/picker.js');
    const reportSrc = readText('tools/diag/suite-report.py');

    return [
        ['liveWallpaper: caps RGBA cache & VP9 copy threshold and lowers glibc mmap threshold to 128 KB', () => {
            const copyMatch = /const COPY_WORTH_BYTES = (\d+) \* 1024 \* 1024;/.exec(rendererSrc);
            assert(copyMatch && Number(copyMatch[1]) <= 64, 'COPY_WORTH_BYTES <= 64 MB');
            const cacheMatch = /const CACHE_BYTES = (\d+) \* 1024 \* 1024;/.exec(rendererSrc);
            assert(cacheMatch && Number(cacheMatch[1]) <= 160, 'CACHE_BYTES <= 160 MB');
            assert(rendererSrc.includes('this._sink = null;') &&
                rendererSrc.includes('this._paintable = null;') &&
                rendererSrc.includes('this._bus = null;'),
                'VideoPlayer._stop releases sink/paintable/bus wrappers');
            assert(hubSrc.includes("launcher.setenv('MALLOC_MMAP_THRESHOLD_', '131072', true);"),
                'hub sets 128 KB mmap threshold so medium GIF frames return to OS');
        }],
        ['focus guards: liveWallpaper hub and DING skip unmanaging windows before focusing/activating', () => {
            assert(hubSrc.includes('!w.customJS_ding?.windowUnmanaged') &&
                hubSrc.includes('!w.customJS_ding.windowUnmanaged'),
                'hub skips unmanaging windows in _giveFocusAway and _iconWindows');
            assert(emulateSrc.includes("window.connect('unmanaging'"),
                'DING marks windowUnmanaged immediately on unmanaging');
            assert(emulateSrc.includes('!window.customJS_ding.windowUnmanaged'),
                'DING _refreshWindows skips unmanaging desktop windows');
        }],
        ['system-monitor: Bar/Pie/Disk unregister MountsMonitor listeners and guard disposed St.DrawingArea', () => {
            const addCount = (sysmonSrc.match(/add_listener\(this\._mountsListener\)/g) || []).length;
            const rmCount = (sysmonSrc.match(/remove_listener\(this\._mountsListener\)/g) || []).length;
            assert(addCount === 3 && rmCount === 3, `expected 3 add/remove_listener pairs, got ${addCount}/${rmCount}`);
            assert(sysmonSrc.includes('this._actorDestroyed = false;') &&
                sysmonSrc.includes("this.actor.connect('destroy', () => {\n            this._actorDestroyed = true;"),
                'Graph tracks actor destruction via destroy signal');
            assert(sysmonSrc.includes("if (!this._actorDestroyed && this.actor)\n            this.actor.queue_repaint();"),
                'Bar/Pie update_mounts guards disposed St.DrawingArea');
            assert(sysmonSrc.includes('this.listeners = [];'),
                'smMountsMonitor.destroy clears listeners');
        }],
        ['system-monitor: slotReadout names its actor and coalesces style-changed relayouts onto BEFORE_REDRAW', () => {
            const start = sysmonSrc.indexOf('function slotReadout(');
            const body = sysmonSrc.slice(start, sysmonSrc.indexOf('\n}\n', start));
            assert(body.includes("name: 'sm-readout-slot'"), 'slot actor is named');
            assert(body.includes('Meta.LaterType.BEFORE_REDRAW'), 'style-changed defers measurement onto BEFORE_REDRAW');
            assert(body.includes("slot.connect('destroy'"), 'slot cleans up pending later on destroy');
        }],
        ['clipboard: handles C-side destroy signal and guards selection/menu helpers after destruction', () => {
            assert(clipboardSrc.includes("this.connect('destroy', () => {"),
                'ClipboardIndicator connects destroy signal for C-side teardown');
            const selIdx = clipboardSrc.indexOf('_onMenuItemSelected (menuItem, autoSet)');
            assert(clipboardSrc.slice(selIdx, selIdx + 120).includes('if (this._destroyed)'),
                '_onMenuItemSelected guards _destroyed');
            const moveIdx = clipboardSrc.indexOf('_moveItemFirst (item)');
            assert(clipboardSrc.slice(moveIdx, moveIdx + 100).includes('if (this._destroyed)'),
                '_moveItemFirst guards _destroyed');
        }],
        ['notification-configurator: guards disposed _bannerBin and shell shutdown in hooks and dispose', () => {
            assert(notifSrc.includes('isShellClosing'), 'imports isShellClosing');
            assert(notifSrc.includes('bannerBin.connect("destroy"'), 'tracks _bannerBin destroy signal');
            assert(notifSrc.includes('_isBannerAlive()'), 'uses _isBannerAlive() guard');
        }],
        ['audio-visualizer: clears panel/box refs on panelBox destroy and guards late UPower callback', () => {
            assert(visSrc.includes("'destroy',\n          () => {\n            entry.box = null\n            entry.panel = null\n          }"),
                'entry.box destroy clears references');
            assert(visSrc.includes('if (!this._capture) return'),
                '_watchPower guards late async completion after disable');
        }],
        ['portal-picker: exits cleanly after idle timeout once GTK4/Adwaita is loaded', () => {
            assert(pickerSrc.includes('IDLE_EXIT_S') && pickerSrc.includes('scheduleIdleExit()') &&
                pickerSrc.includes('cancelIdleExit()'),
                'picker schedules and cancels idle exit');
        }],
        ['suite-report: surfaces non-suite shell warnings (disposed / focusable / stage views)', () => {
            assert(reportSrc.includes('SHELL_WARN') && reportSrc.includes('shell warnings'),
                'suite-report includes non-suite shell warnings section');
        }],
    ];
}
