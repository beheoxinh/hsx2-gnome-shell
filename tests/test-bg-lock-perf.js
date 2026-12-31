// Regression & contract tests for desktop background + lock screen performance,
// cross-distro dependency detection, hybrid/single-GPU portability, VP9 auto-cache,
// memory/FD leak prevention, and idle timer gating.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    detectDistro,
    evaluateLiveDeps,
    evaluateLockDeps,
    installHint,
    isMissingDepError,
} from '../lib/liveWallpaper/deps.js';
import {
    detectGpuInfo,
    isHardwareDecoderName,
    isSoftwareDecoderName,
    rendererGpuEnv,
    selectHomeMonitor,
    unionArea,
} from '../lib/liveWallpaper/media.js';

function readText(relPath) {
    const file = Gio.File.new_for_path(`${GLib.get_current_dir()}/${relPath}`);
    const [ok, bytes] = file.load_contents(null);
    if (!ok)
        throw new Error(`Cannot read ${relPath}`);
    return new TextDecoder().decode(bytes);
}

const FULL_CAPS = {
    gstAvailable: true,
    hasGtk4Sink: true,
    hasPlaybin: true,
    hasGifLibav: true,
    hasGlycin: true,
    hasVp9Enc: true,
    hasWebmMux: true,
    hasHwVp9: true,
    hasHwH264: true,
    hasHwAv1: true,
    hasNvDec: false,
    gpuVendor: 'intel',
    hybrid: true,
};

export function run({assert, assertEqual}) {
    const hubSrc = readText('lib/liveWallpaper/hub.js');
    const rendererSrc = readText('lib/liveWallpaper/renderer.js');
    const transcodeSrc = readText('lib/liveWallpaper/transcode.js');
    const controllerSrc = readText('modules/alienware-desktop-enable-gnome@hsx2coder/background/controller.js');
    const bgPrefsSrc = readText('modules/alienware-desktop-enable-gnome@hsx2coder/background/prefsPage.js');
    const lockSrc = readText('modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/lock-screen/subsystem.js');
    const stripSrc = readText('modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/lock-screen/strip.js');
    const gcmPrefsSrc = readText('modules/alienware-gnome-customizer-manager@hsx2coder/prefs.js');

    return [
        ['rendererGpuEnv: pins Intel iGPU + disables CUDA/OBS on hybrid Intel+NVIDIA (Fedora/Ubuntu/Arch dri paths)', () => {
            for (const driPath of [
                '/usr/lib64/dri/iHD_drv_video.so',
                '/usr/lib/x86_64-linux-gnu/dri/iHD_drv_video.so',
                '/usr/lib/dri/iHD_drv_video.so',
            ]) {
                const env = rendererGpuEnv('auto', {
                    exists: p => p === driPath,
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
                assertEqual(env.LIBVA_DRIVER_NAME, 'iHD', `intel vaapi (${driPath})`);
                assertEqual(env.CUDA_VISIBLE_DEVICES, '', 'disable cuda dgpu probe');
                assertEqual(env.OBS_VKCAPTURE, '0', 'disable obs vkcapture');
            }
        }],
        ['rendererGpuEnv: pins AMD iGPU on hybrid AMD+NVIDIA with radeonsi VA-API', () => {
            const env = rendererGpuEnv('power-saving', {
                exists: p => p === '/usr/lib64/dri/radeonsi_drv_video.so',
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
            assertEqual(env.LIBVA_DRIVER_NAME, 'radeonsi', 'amd vaapi');
            assertEqual(env.CUDA_VISIBLE_DEVICES, '', 'disable cuda on hybrid amd+nv');
            assertEqual(env.OBS_VKCAPTURE, '0', 'disable obs vkcapture');
        }],
        ['rendererGpuEnv: returns empty object on single-GPU, NVIDIA-only, or VM systems', () => {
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
            assertEqual(detectGpuInfo({
                exists: () => false,
                listDir: dir => dir.endsWith('egl_vendor.d') ? ['10_nvidia.json'] : [],
            }).vendor, 'nvidia', 'nvidia-only vendor detected');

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
        ['decoder classification: distinguishes CPU software decoders from GPU hardware decoders', () => {
            for (const sw of ['avdec_h264', 'avdec_h265', 'openh264dec', 'vp9dec', 'dav1ddec'])
                assert(isSoftwareDecoderName(sw) && !isHardwareDecoderName(sw), `${sw} is software`);
            for (const hw of ['vah264dec', 'vavp9dec', 'vaav1dec', 'qsvvp9dec', 'nvh264dec', 'v4l2h264dec', 'vulkanh264dec'])
                assert(isHardwareDecoderName(hw) && !isSoftwareDecoderName(hw), `${hw} is hardware`);
        }],
        ['deps: detects distro family accurately across Fedora/Nobara, Ubuntu/Debian, Arch, openSUSE', () => {
            assertEqual(detectDistro('ID=nobara\nID_LIKE=fedora\n'), 'fedora', 'nobara');
            assertEqual(detectDistro('ID=ubuntu\nID_LIKE=debian\n'), 'debian', 'ubuntu');
            assertEqual(detectDistro('ID=pop\nID_LIKE="ubuntu debian"\n'), 'debian', 'pop_os');
            assertEqual(detectDistro('ID=cachyos\nID_LIKE=arch\n'), 'arch', 'cachyos');
            assertEqual(detectDistro('ID="opensuse-tumbleweed"\nID_LIKE="opensuse suse"\n'), 'suse', 'opensuse');
            assertEqual(detectDistro('ID=nixos\n'), 'unknown', 'unknown fallback');

            for (const distro of ['fedora', 'debian', 'arch', 'suse', 'unknown']) {
                for (const id of ['gtk4_sink', 'gif_libav', 'glycin', 'vp9_cache', 'vaapi_intel_h264', 'vaapi_amd', 'vaapi_generic'])
                    assert(installHint(distro, id).length > 10, `hint ${distro}:${id}`);
            }
        }],
        ['deps: evaluateLiveDeps reports accurate errors/warnings/info across machine configurations', () => {
            // 1) Full Intel/AMD HW stack -> clean, zero noise
            const clean = evaluateLiveDeps(FULL_CAPS, 'fedora', 'auto');
            assertEqual(clean.ok, true, 'full stack ok');
            assertEqual(clean.issues.length, 0, 'full stack zero issues');

            // 2) Single-GPU NVIDIA desktop -> clean, zero noise
            const nvDesktop = evaluateLiveDeps({
                ...FULL_CAPS, hasHwVp9: false, hasHwH264: false, hasHwAv1: false,
                hasNvDec: true, gpuVendor: 'nvidia', hybrid: false,
            }, 'arch', 'auto');
            assertEqual(nvDesktop.ok, true, 'nvidia desktop ok');
            assertEqual(nvDesktop.issues.length, 0, 'nvidia desktop zero issues');

            // 3) Missing gtk4paintablesink -> critical error with distro command
            const noSink = evaluateLiveDeps({...FULL_CAPS, hasGtk4Sink: false}, 'debian', 'auto');
            assertEqual(noSink.ok, false, 'missing sink not ok');
            assertEqual(noSink.issues[0].severity, 'error', 'error severity');
            assert(noSink.issues[0].command.includes('apt install gstreamer1.0-gtk4'), 'ubuntu install hint');

            // 4) Fedora free Intel VA-API (VP9 yes, H.264 no) -> info mentioning auto-cache + swap cmd
            const freeIntel = evaluateLiveDeps({...FULL_CAPS, hasHwH264: false}, 'fedora', 'auto');
            assertEqual(freeIntel.ok, true, 'free intel still ok');
            assertEqual(freeIntel.issues.length, 1, 'one advisory');
            assertEqual(freeIntel.issues[0].id, 'hw_h264_missing', 'hw_h264_missing');
            assert(freeIntel.issues[0].message.includes('auto-cache as hardware-decoded VP9'), 'mentions vp9 auto-cache');
            assert(freeIntel.issues[0].command.includes('intel-media-driver'), 'fedora swap hint');

            // 5) VM / no HW decoders -> warning with generic hint; suppressed in software mode
            const noHw = evaluateLiveDeps({
                ...FULL_CAPS, hasHwVp9: false, hasHwH264: false, hasHwAv1: false, gpuVendor: 'amd',
            }, 'arch', 'auto');
            assert(noHw.issues.some(i => i.id === 'no_hw_decode' && i.severity === 'warning' && i.command.includes('pacman')),
                'arch amd warning');
            const swMode = evaluateLiveDeps({
                ...FULL_CAPS, hasHwVp9: false, hasHwH264: false, hasHwAv1: false, gpuVendor: 'amd',
            }, 'arch', 'software');
            assertEqual(swMode.issues.length, 0, 'software mode suppresses hw warnings');

            // 6) Missing both gif_libav and glycin -> warning
            const noAnim = evaluateLiveDeps({...FULL_CAPS, hasGifLibav: false, hasGlycin: false}, 'suse', 'auto');
            assert(noAnim.issues.some(i => i.id === 'gif_libav' && i.severity === 'warning' && i.command.includes('zypper')),
                'missing anim decoders warning');
        }],
        ['deps: evaluateLockDeps flags missing fonts, disabled live setting, and critical video errors', () => {
            const ok = evaluateLockDeps({fonts: ['Doto', 'Bitcount Single', 'Inter'], hasLockVideo: false, styleEnabled: true});
            assertEqual(ok.issues.length, 0, 'all fonts present -> no issues');

            const off = evaluateLockDeps({fonts: [], hasLockVideo: true, liveEnabled: false, styleEnabled: false});
            assertEqual(off.issues.length, 0, 'style disabled -> no issues');

            const liveReport = evaluateLiveDeps({...FULL_CAPS, hasGtk4Sink: false}, 'fedora', 'auto');
            const missing = evaluateLockDeps({
                fonts: ['Inter'], hasLockVideo: true, liveEnabled: false, liveReport, styleEnabled: true,
            });
            assertEqual(missing.ok, false, 'critical video dep propagates');
            assert(missing.issues.some(i => i.id === 'lock_fonts'), 'missing clock fonts flagged');
            assert(missing.issues.some(i => i.id === 'lock_live_disabled'), 'disabled live wallpapers flagged');
            assert(missing.issues.some(i => i.id === 'gtk4_sink' && i.severity === 'error'), 'missing sink flagged');
            assert(isMissingDepError('GStreamer is missing gtk4paintablesink or playbin'), 'missing dep detector matches');
        }],
        ['media: unionArea computes exact clipped rectangle union for tiled and overlapping windows', () => {
            const bounds = {x: 3840, y: 28, width: 1920, height: 1124};
            assertEqual(unionArea([], bounds), 0, 'empty rects');
            // Two side-by-side half-tiled windows cover 100% of the monitor work area
            const tiled = [
                {x: 3840, y: 28, width: 960, height: 1124},
                {x: 4800, y: 28, width: 960, height: 1124},
            ];
            assertEqual(unionArea(tiled, bounds), 1920 * 1124, 'two tiled halves = 100%');
            // Three overlapping floating windows stacked in the center do NOT double-count
            const stacked = [
                {x: 4000, y: 100, width: 600, height: 400},
                {x: 4000, y: 100, width: 600, height: 400},
                {x: 4100, y: 150, width: 600, height: 400},
            ];
            const area = unionArea(stacked, bounds);
            assert(area > 600 * 400 && area < 2 * 600 * 400, `stacked union bounded (${area})`);
        }],
        ['media: selectHomeMonitor keeps each monitor entry on its own monitor and re-seats shared entries away from covered monitors', () => {
            const monitors = [
                {index: 0, width: 1920, height: 1080, scale: 1.0},   // middle HDMI-1
                {index: 1, width: 1920, height: 1200, scale: 1.333}, // right eDP-1 (high DPI)
                {index: 2, width: 1920, height: 1200, scale: 1.0},   // left DP-1 (same logical size!)
            ];
            // 1) Left monitor's own wallpaper MUST stay on left monitor (2), NEVER stolen by higher-scale right monitor (1)
            const leftOnly = selectHomeMonitor(monitors, 1920, 1200, {
                layerMonitors: new Set([2]),
                coverage: ['none', 'none', 'none'],
                overlap: [0, 0, 0],
            });
            assertEqual(leftOnly.index, 2, 'left monitor entry stays on left monitor 2');

            // 2) Right monitor's own wallpaper stays on right monitor (1)
            const rightOnly = selectHomeMonitor(monitors, 1920, 1200, {
                layerMonitors: new Set([1]),
                coverage: ['none', 'none', 'none'],
                overlap: [0, 0, 0],
            });
            assertEqual(rightOnly.index, 1, 'right monitor entry stays on right monitor 1');

            // 3) Shared wallpaper across right (1) + left (2): both clear -> picks sharper right monitor (1)
            const sharedClear = selectHomeMonitor(monitors, 1920, 1200, {
                layerMonitors: new Set([1, 2]),
                coverage: ['none', 'none', 'none'],
                overlap: [0, 0, 0],
            });
            assertEqual(sharedClear.index, 1, 'shared uncovered prefers higher scale monitor 1');

            // 4) Shared wallpaper when right (1) is maximized -> re-seats to uncovered left monitor (2)
            const sharedRightMax = selectHomeMonitor(monitors, 1920, 1200, {
                layerMonitors: new Set([1, 2]),
                coverage: ['none', 'maximized', 'none'],
                overlap: [0, 1.0, 0],
            });
            assertEqual(sharedRightMax.index, 2, 'shared entry moves to uncovered left monitor 2 when right is maximized');

            // 5) Shared wallpaper when right (1) is 100% covered by tiled non-maximized windows -> re-seats to left (2)
            const sharedRightTiled = selectHomeMonitor(monitors, 1920, 1200, {
                layerMonitors: new Set([1, 2]),
                coverage: ['none', 'none', 'none'],
                overlap: [0, 0.99, 0.2],
            });
            assertEqual(sharedRightTiled.index, 2, 'shared entry moves to uncovered left monitor 2 when right is occluded by tiled windows');
        }],
        ['hub: connects window monitor-crossing and destroy signals, checks borderless fullscreen, applies GPU env, and notifies on missing deps', () => {
            assert(hubSrc.includes("this._connect(global.display, 'window-entered-monitor', sync)"), 'window-entered-monitor connected');
            assert(hubSrc.includes("this._connect(global.display, 'window-left-monitor', sync)"), 'window-left-monitor connected');
            assert(hubSrc.includes("this._connect(global.window_manager, 'destroy', sync)"), 'wm destroy connected');
            assert(hubSrc.includes('window.is_monitor_sized?.() && !isMaximized(window)'), 'borderless fullscreen covered without breaking maximized rule');
            assert(hubSrc.includes('get animatesOnLock()'), 'animatesOnLock getter exposed');
            assert(hubSrc.includes('rendererGpuEnv(decoderMode)'), 'rendererGpuEnv applied in _ensureProcess');
            assert(hubSrc.includes("launcher.unsetenv('OBS_VKCAPTURE')"), 'OBS_VKCAPTURE unset on renderer');
            assert(hubSrc.includes('isMissingDepError(message)') && hubSrc.includes('Main.notify('),
                'hub shows one-shot notification on missing dependency');
            assert(hubSrc.includes('selectHomeMonitor(') && hubSrc.includes('move_to_monitor(monitor.index)'),
                'hub uses selectHomeMonitor and explicit move_to_monitor to prevent cross-monitor occlusion freezes');
        }],
        ['renderer & transcode: pauses GIF decode when paused, triggers GC, runs Gtk.init before Gst.init, and auto-caches SW-decoded videos as VP9', () => {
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
                'Gtk.init() and unsetenv(WAYLAND_SOCKET) must precede Gst.init(null)');
            assert(rendererSrc.includes('_usesSoftwareDecoder()') && rendererSrc.includes('_shouldCacheVideo()'),
                'VideoPlayer detects software-decoded loop videos for VP9 auto-caching');
            assert(transcodeSrc.includes("args[0] === '--video'") && transcodeSrc.includes('transcodeVideo('),
                'transcode.js supports --video mode for H.264/HEVC -> VP9 caching');
            const segIdx = rendererSrc.indexOf('Gst.MessageType.SEGMENT_DONE');
            const segSlice = rendererSrc.slice(segIdx, segIdx + 240);
            assert(segSlice.includes('this._next?.hasPicture') && segSlice.includes('this._handOver()'),
                'VideoPlayer hands over to cached VP9 copy on SEGMENT_DONE loop boundary');
        }],
        ['controller & prefs: releases LiveHub when disabled and wires dependency warning banners in Background & Lock Screen prefs', () => {
            const block = controllerSrc.slice(
                controllerSrc.indexOf('if (key === BG_KEYS.LIVE_ENABLED)'),
                controllerSrc.indexOf('if (key === BG_KEYS.SOURCE || key === BG_KEYS.FILE)'),
            );
            assert(block.includes('this._releaseHub()'), 'LIVE_ENABLED=false calls _releaseHub()');
            assert(block.includes('this._cancelVideoWait()'), 'LIVE_ENABLED=false cancels pending video wait');
            assert(bgPrefsSrc.includes('probeLiveDepsAsync') && bgPrefsSrc.includes('syncDepIssueRows'),
                'Background prefs probes live deps asynchronously and displays banners');
            assert(gcmPrefsSrc.includes('attachLockDepBanners'),
                'GCM Lock Screen prefs attaches lock screen dependency banners');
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
