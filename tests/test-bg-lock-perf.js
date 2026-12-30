// Regression & contract tests for desktop background + lock screen performance,
// hybrid GPU pinning, memory/FD leak prevention, and idle timer gating.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {rendererGpuEnv} from '../lib/liveWallpaper/media.js';

function readText(relPath) {
    const file = Gio.File.new_for_path(`${GLib.get_current_dir()}/${relPath}`);
    const [ok, bytes] = file.load_contents(null);
    if (!ok)
        throw new Error(`Cannot read ${relPath}`);
    return new TextDecoder().decode(bytes);
}

export function run({assert, assertEqual}) {
    const hubSrc = readText('lib/liveWallpaper/hub.js');
    const rendererSrc = readText('lib/liveWallpaper/renderer.js');
    const controllerSrc = readText('modules/alienware-desktop-enable-gnome@hsx2coder/background/controller.js');
    const lockSrc = readText('modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/lock-screen/subsystem.js');
    const stripSrc = readText('modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/lock-screen/strip.js');

    return [
        ['rendererGpuEnv: pins Intel iGPU + disables OBS capture on hybrid Intel+NVIDIA machine', () => {
            const env = rendererGpuEnv('auto', {
                exists: p => p === '/usr/lib64/dri/iHD_drv_video.so',
                listDir: dir => {
                    if (dir.endsWith('egl_vendor.d'))
                        return ['10_nvidia.json', '50_mesa.json'];
                    if (dir.endsWith('icd.d'))
                        return ['intel_icd.x86_64.json', 'intel_icd.i686.json', 'nvidia_icd.json', 'lvp_icd.x86_64.json'];
                    if (dir === '/dev/dri')
                        return ['card0', 'card1', 'renderD128', 'renderD129'];
                    return [];
                },
            });
            assertEqual(env.__EGL_VENDOR_LIBRARY_FILENAMES, '/usr/share/glvnd/egl_vendor.d/50_mesa.json', 'mesa egl');
            assertEqual(env.VK_DRIVER_FILES, '/usr/share/vulkan/icd.d/intel_icd.x86_64.json', 'vk driver');
            assertEqual(env.VK_ICD_FILENAMES, '/usr/share/vulkan/icd.d/intel_icd.x86_64.json', 'vk icd');
            assertEqual(env.LIBVA_DRIVER_NAME, 'iHD', 'intel vaapi');
            assertEqual(env.CUDA_VISIBLE_DEVICES, '', 'disable cuda dgpu probe');
            assertEqual(env.OBS_VKCAPTURE, '0', 'disable obs vkcapture');
        }],
        ['rendererGpuEnv: pins AMD iGPU on hybrid AMD+NVIDIA without forcing Intel VAAPI', () => {
            const env = rendererGpuEnv('power-saving', {
                exists: () => false,
                listDir: dir => {
                    if (dir.endsWith('egl_vendor.d'))
                        return ['10_nvidia.json', '50_mesa.json'];
                    if (dir.endsWith('icd.d'))
                        return ['radeon_icd.x86_64.json', 'nvidia_icd.json'];
                    if (dir === '/dev/dri')
                        return ['renderD128', 'renderD129'];
                    return [];
                },
            });
            assertEqual(env.__EGL_VENDOR_LIBRARY_FILENAMES, '/usr/share/glvnd/egl_vendor.d/50_mesa.json', 'mesa egl');
            assertEqual(env.VK_DRIVER_FILES, '/usr/share/vulkan/icd.d/radeon_icd.x86_64.json', 'radeon vk');
            assertEqual(env.LIBVA_DRIVER_NAME, undefined, 'no iHD on AMD');
            assertEqual(env.OBS_VKCAPTURE, '0', 'disable obs vkcapture');
        }],
        ['rendererGpuEnv: returns empty object on single-GPU or NVIDIA-only systems', () => {
            const singleGpu = rendererGpuEnv('auto', {
                exists: () => true,
                listDir: dir => {
                    if (dir.endsWith('egl_vendor.d'))
                        return ['10_nvidia.json', '50_mesa.json'];
                    if (dir.endsWith('icd.d'))
                        return ['intel_icd.x86_64.json', 'nvidia_icd.json'];
                    if (dir === '/dev/dri')
                        return ['renderD128'];
                    return [];
                },
            });
            assertEqual(Object.keys(singleGpu).length, 0, 'single render node -> no override');

            const nvidiaOnly = rendererGpuEnv('auto', {
                exists: () => false,
                listDir: dir => {
                    if (dir.endsWith('egl_vendor.d'))
                        return ['10_nvidia.json'];
                    if (dir.endsWith('icd.d'))
                        return ['nvidia_icd.json'];
                    if (dir === '/dev/dri')
                        return ['renderD128', 'renderD129'];
                    return [];
                },
            });
            assertEqual(Object.keys(nvidiaOnly).length, 0, 'no mesa vendor -> no override');

            const igpuOnly = rendererGpuEnv('auto', {
                exists: () => true,
                listDir: dir => {
                    if (dir.endsWith('egl_vendor.d'))
                        return ['50_mesa.json'];
                    if (dir.endsWith('icd.d'))
                        return ['intel_icd.x86_64.json'];
                    if (dir === '/dev/dri')
                        return ['renderD128', 'renderD129'];
                    return [];
                },
            });
            assertEqual(Object.keys(igpuOnly).length, 0, 'no nvidia -> no override');
        }],
        ['hub: connects window monitor-crossing and destroy signals, checks borderless fullscreen, and applies GPU env', () => {
            assert(hubSrc.includes("this._connect(global.display, 'window-entered-monitor', sync)"), 'window-entered-monitor connected');
            assert(hubSrc.includes("this._connect(global.display, 'window-left-monitor', sync)"), 'window-left-monitor connected');
            assert(hubSrc.includes("this._connect(global.window_manager, 'destroy', sync)"), 'wm destroy connected');
            assert(hubSrc.includes('window.is_monitor_sized?.() && !isMaximized(window)'), 'borderless fullscreen covered without breaking maximized rule');
            assert(hubSrc.includes('get animatesOnLock()'), 'animatesOnLock getter exposed');
            assert(hubSrc.includes('rendererGpuEnv(decoderMode)'), 'rendererGpuEnv applied in _ensureProcess');
            assert(hubSrc.includes("launcher.unsetenv('OBS_VKCAPTURE')"), 'OBS_VKCAPTURE unset on renderer');
        }],
        ['renderer: TexturePlayer pauses GIF decode when paused after frame 1, triggers GC, and runs Gtk.init before Gst.init', () => {
            assert(rendererSrc.includes('this._pauseGif()') && rendererSrc.includes('this._resumeGif()'),
                'TexturePlayer pauses and resumes GIF decoding when covered/paused');
            assert(rendererSrc.includes('this._drop(bytes);'),
                '_addGifFrame accounts for temporary extract_dup bytes to cap peak RSS');
            const removeBody = rendererSrc.slice(
                rendererSrc.indexOf('    remove(surface) {\n        this.surfaces.delete(surface);\n        if (this.surfaces.size) {\n            this.update();\n            return;\n        }'),
                rendererSrc.indexOf('    setVolume() {}'),
            );
            assert(removeBody.includes('collectSoon()'), 'TexturePlayer.remove triggers collectSoon to reclaim freed frames');
            const gtkIdx = rendererSrc.indexOf('Gtk.init();');
            const unsetIdx = rendererSrc.indexOf("GLib.unsetenv('WAYLAND_SOCKET');");
            const gstIdx = rendererSrc.indexOf('Gst.init(null);');
            assert(gtkIdx > 0 && unsetIdx > gtkIdx && gstIdx > unsetIdx,
                'Gtk.init() and unsetenv(WAYLAND_SOCKET) must precede Gst.init(null) so gst-plugin-scanner never steals WAYLAND_SOCKET');
        }],
        ['controller: turning off live wallpapers releases LiveHub and cancels pending video wait', () => {
            const block = controllerSrc.slice(
                controllerSrc.indexOf('if (key === BG_KEYS.LIVE_ENABLED)'),
                controllerSrc.indexOf('if (key === BG_KEYS.SOURCE || key === BG_KEYS.FILE)'),
            );
            assert(block.includes('this._releaseHub()'), 'LIVE_ENABLED=false calls _releaseHub()');
            assert(block.includes('this._cancelVideoWait()'), 'LIVE_ENABLED=false cancels pending video wait');
        }],
        ['lock-screen: hides prompt blur actor on clock page when moving, disables zero-radius blur, caches blur on lock-still, cleans clock signals', () => {
            const makeBg = lockSrc.slice(lockSrc.indexOf('    _makeBackground('), lockSrc.indexOf('    _lockBackground('));
            assert(makeBg.includes('hub?.animatesOnLock'), 'lock-still uses cached blur instead of treating frozen frame as moving');
            assert(makeBg.includes('blur.enabled = false'), 'zero-radius blur effect disabled completely');
            assert(makeBg.includes('prompt.visible = floor > 0'), 'prompt copy unmapped on clock page when live wallpaper animates');

            const lockBg = lockSrc.slice(lockSrc.indexOf('    _lockBackground('), lockSrc.indexOf('    // ---------- clock page'));
            assert(lockBg.includes('parts.prompt.visible = opacity > 0'), '_lockBackground toggles prompt.visible with opacity');

            const clockStyle = lockSrc.slice(lockSrc.indexOf('    _clockStyle('), lockSrc.indexOf('    _boldClock('));
            assert(clockStyle.includes("clock.connect('destroy'") && clockStyle.includes('delete clock._hsx2'),
                '_clockStyle clears clock._hsx2 on destroy without touching GNOME-disposed _wallClock');

            const destroy = lockSrc.slice(lockSrc.indexOf('    destroy() {'), lockSrc.indexOf('    _sizes() {'));
            assert(destroy.includes('this._heldImage = null') && destroy.includes('this._heldFile = null'),
                'LockScreenStyle.destroy clears held image references');
        }],
        ['lock-screen strip: gates 1Hz MPRIS poll on mapped/visible/opacity/PowerSaveMode and deduplicates progress width', () => {
            assert(stripSrc.includes('_shouldPoll()') && stripSrc.includes('this._screenOff'), 'poll gated on PowerSaveMode');
            assert(stripSrc.includes("this.actor.connect('notify::mapped'"), 'watches mapped state');
            assert(stripSrc.includes("parent.connect('notify::opacity'"), 'watches parent overlay opacity');
            assert(stripSrc.includes('this._posInFlight') && stripSrc.includes('this._posCancellable'),
                'D-Bus Position query has in-flight guard and cancellable');
            assert(stripSrc.includes('w !== this._lastFillWidth'), 'progress fill width writes deduplicated');
        }],
    ];
}
