// Pure helpers for live (video / animated) wallpapers. No Shell or GTK imports:
// used by the shell hub, the preferences window and the unit tests.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export const VIDEO_EXTENSIONS = Object.freeze(['mp4', 'm4v', 'webm', 'mkv', 'mov', 'ogv', 'avi']);
// May hold more than one frame; the header decides (see kindFromHeader)
const ANIMATABLE_EXTENSIONS = Object.freeze(['gif', 'webp', 'png', 'apng', 'avif']);
const HEADER_BYTES = 64 * 1024;

export function extensionOf(path) {
    const name = String(path ?? '');
    const dot = name.lastIndexOf('.');
    return dot < 0 || dot < name.lastIndexOf('/') ? '' : name.slice(dot + 1).toLowerCase();
}

export function isVideoPath(path) {
    return VIDEO_EXTENSIONS.includes(extensionOf(path));
}

const ascii = (bytes, from, to) => String.fromCharCode(...bytes.subarray(from, to));

/** 'video' | 'animation' | 'image', from the file name and its first bytes */
export function kindFromHeader(path, bytes) {
    if (isVideoPath(path))
        return 'video';
    const ext = extensionOf(path);
    if (!ANIMATABLE_EXTENSIONS.includes(ext) || !bytes || bytes.length < 16)
        return 'image';
    // A GIF does not say up front how many frames it has: the renderer shows a
    // single-frame one as a still and stops.
    if (ascii(bytes, 0, 4) === 'GIF8')
        return 'animation';
    if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 16) === 'WEBPVP8X')
        return bytes[20] & 0x02 ? 'animation' : 'image';
    if (bytes[0] === 0x89 && ascii(bytes, 1, 4) === 'PNG') {
        // APNG has its acTL chunk before the first IDAT
        for (let at = 8; at + 8 <= bytes.length;) {
            const length = bytes[at] * 0x1000000 + (bytes[at + 1] << 16) + (bytes[at + 2] << 8) + bytes[at + 3];
            const type = ascii(bytes, at + 4, at + 8);
            if (type === 'acTL')
                return 'animation';
            if (type === 'IDAT')
                break;
            at += 12 + length;
        }
        return 'image';
    }
    if (ascii(bytes, 4, 12) === 'ftypavis')
        return 'animation';
    return 'image';
}

/**
 * {width, height, frames} of a GIF, read from its block structure without
 * decoding anything; null when the bytes are not a GIF.
 */
export function gifInfo(bytes) {
    if (!bytes || bytes.length < 13 || ascii(bytes, 0, 4) !== 'GIF8')
        return null;
    const table = flags => flags & 0x80 ? 3 << ((flags & 7) + 1) : 0;
    let at = 13 + table(bytes[10]);
    let frames = 0;
    const skipBlocks = () => {
        while (at < bytes.length && bytes[at])
            at += bytes[at] + 1;
        at++;
    };
    while (at < bytes.length) {
        if (bytes[at] === 0x21) {
            at += 2;
        } else if (bytes[at] === 0x2c && at + 10 <= bytes.length) {
            frames++;
            // descriptor, its colour table, the LZW code size
            at += 11 + table(bytes[at + 9]);
        } else {
            break;
        }
        skipBlocks();
    }
    return {width: bytes[6] | bytes[7] << 8, height: bytes[8] | bytes[9] << 8, frames};
}

const _kinds = new Map();

/** Kind of a file on disk, cached per path and modification time */
export function mediaKind(path) {
    if (isVideoPath(path))
        return 'video';
    if (!ANIMATABLE_EXTENSIONS.includes(extensionOf(path)))
        return 'image';
    const file = Gio.File.new_for_path(path);
    try {
        const info = file.query_info('time::modified,standard::size', Gio.FileQueryInfoFlags.NONE, null);
        const stamp = `${info.get_attribute_uint64('time::modified')}:${info.get_size()}`;
        const hit = _kinds.get(path);
        if (hit?.stamp === stamp)
            return hit.kind;
        const stream = file.read(null);
        const bytes = stream.read_bytes(HEADER_BYTES, null).get_data();
        stream.close(null);
        const kind = kindFromHeader(path, bytes);
        if (_kinds.size > 500)
            _kinds.clear();
        _kinds.set(path, {stamp, kind});
        return kind;
    } catch {
        return 'image';
    }
}

/** background-style → how the frame fills the monitor */
export function fitForStyle(style) {
    return {scaled: 'contain', stretched: 'fill', centered: 'scale-down'}[style] ?? 'cover';
}

export function cacheDir() {
    return GLib.build_filenamev([GLib.get_user_cache_dir(), 'alienware-live-wallpaper']);
}

/** Still picture of a video, drawn by the renderer; used while it is not playing yet */
export function posterPath(path, stamp) {
    const sum = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA1, `${path}:${stamp}`, -1);
    return GLib.build_filenamev([cacheDir(), `${sum}.png`]);
}

export function posterFor(path) {
    const stamp = stampOf(path);
    return stamp && posterPath(path, stamp);
}

/** Video copy of a GIF, which costs less to play than the GIF (transcode.js) */
export function copyFor(path) {
    const stamp = stampOf(path);
    return stamp && posterPath(path, stamp).replace(/png$/, 'webm');
}

// a changed file is another file
function stampOf(path) {
    try {
        const info = Gio.File.new_for_path(path).query_info('time::modified,standard::size',
            Gio.FileQueryInfoFlags.NONE, null);
        return `${info.get_attribute_uint64('time::modified')}:${info.get_size()}`;
    } catch {
        return null;
    }
}

/**
 * Why one renderer surface should stand still, or null to play.
 *
 * env: {screenOff, sleeping, onBattery, pauseOnBattery, locked, onLock,
 *       pauseMode: 'never'|'fullscreen'|'maximized', overview,
 *       coverage: Array<'none'|'maximized'|'fullscreen'> per monitor}
 * layers: [{monitor, lock}] — the places the surface is shown in
 */
export function pauseReason(env, layers) {
    if (env.screenOff || env.sleeping)
        return 'screen-off';
    if (env.onBattery && env.pauseOnBattery)
        return 'battery';
    const shown = layers.filter(l => l.lock === env.locked);
    if (!shown.length)
        return 'hidden';
    if (env.locked)
        return env.onLock ? null : 'lock-still';
    if (env.overview || env.pauseMode === 'never')
        return null;
    const covered = l => {
        const c = env.coverage[l.monitor] ?? 'none';
        return c === 'fullscreen' || (c === 'maximized' && env.pauseMode === 'maximized');
    };
    return shown.every(covered) ? 'covered' : null;
}

/** GStreamer decoder ranks for the live-decoder setting */
export function decoderRanks(mode) {
    const va = ['vaav1dec', 'vavp9dec', 'vavp8dec', 'vah264dec', 'vah265dec'];
    const nv = ['nvh264dec', 'nvh265dec', 'nvav1dec', 'nvvp9dec', 'nvvp8dec', 'nvmpeg2videodec', 'nvmpeg4videodec'];
    const set = (names, rank) => names.map(n => `${n}:${rank}`);
    // MAX: chosen over NVDEC and software whenever the iGPU can decode it
    if (mode === 'power-saving')
        return [...set(va, 'MAX'), ...set(nv, 'NONE')].join(',');
    if (mode === 'software')
        return [...set(va, 'NONE'), ...set(nv, 'NONE')].join(',');
    return set(va, 'MAX').join(',');
}

const VA_DRI_DIRS = ['/usr/lib64/dri', '/usr/lib/x86_64-linux-gnu/dri', '/usr/lib/dri'];

function defaultListDir(dir) {
    try {
        const en = Gio.File.new_for_path(dir).enumerate_children(
            'standard::name', Gio.FileQueryInfoFlags.NONE, null);
        const names = [];
        let info;
        while ((info = en.next_file(null)) !== null)
            names.push(info.get_name());
        en.close(null);
        return names;
    } catch {
        return [];
    }
}

function hasDriDriver(filename, exists) {
    return VA_DRI_DIRS.some(dir => exists(`${dir}/${filename}`));
}

/**
 * Identify the system's primary GPU configuration (portable across Fedora,
 * Debian/Ubuntu, Arch, openSUSE, hybrid laptops, single-GPU desktops, and VMs).
 */
export function detectGpuInfo({
    eglDir = '/usr/share/glvnd/egl_vendor.d',
    vulkanDir = '/usr/share/vulkan/icd.d',
    driDir = '/dev/dri',
    exists = p => GLib.file_test(p, GLib.FileTest.EXISTS),
    listDir = defaultListDir,
} = {}) {
    const eglFiles = listDir(eglDir);
    const hasMesa = eglFiles.includes('50_mesa.json');
    const hasNvidiaEgl = eglFiles.some(n => n.includes('nvidia'));
    const renderNodes = listDir(driDir).filter(n => n.startsWith('renderD'));
    const vkFiles = listDir(vulkanDir).filter(n => n.endsWith('.json') && !/i686/.test(n)).sort();
    const intelIcds = vkFiles.filter(n => /intel/i.test(n)).map(n => `${vulkanDir}/${n}`);
    const amdIcds = vkFiles.filter(n => /radeon|amd/i.test(n)).map(n => `${vulkanDir}/${n}`);
    const igpuIcds = [...intelIcds, ...amdIcds];
    const hasIntelVa = hasDriDriver('iHD_drv_video.so', exists) || hasDriDriver('i965_drv_video.so', exists);
    const hasIntelIhd = hasDriDriver('iHD_drv_video.so', exists);
    const hasAmdVa = hasDriDriver('radeonsi_drv_video.so', exists);

    const hybrid = hasMesa && hasNvidiaEgl && renderNodes.length >= 2 && igpuIcds.length > 0;
    let vendor = 'unknown';
    if (intelIcds.length && hasIntelVa)
        vendor = 'intel';
    else if (amdIcds.length && hasAmdVa)
        vendor = 'amd';
    else if (intelIcds.length)
        vendor = 'intel';
    else if (amdIcds.length)
        vendor = 'amd';
    else if (hasNvidiaEgl)
        vendor = 'nvidia';

    return {
        vendor,
        hybrid,
        hasMesa,
        hasNvidiaEgl,
        renderNodeCount: renderNodes.length,
        intelIcds,
        amdIcds,
        igpuIcds,
        hasIntelIhd,
        hasIntelVa,
        hasAmdVa,
    };
}

/**
 * Environment overrides that keep the wallpaper renderer on the integrated GPU
 * on hybrid (iGPU + NVIDIA dGPU) systems so a 24/7 wallpaper process never
 * wakes the dGPU out of RTD3 or forces cross-GPU DMA-BUF copies.
 * Returns an empty object on single-GPU or NVIDIA-only machines.
 */
export function rendererGpuEnv(_mode, opts = {}) {
    const eglDir = opts.eglDir ?? '/usr/share/glvnd/egl_vendor.d';
    const info = detectGpuInfo(opts);
    const env = {};
    if (!info.hybrid)
        return env;

    env.__EGL_VENDOR_LIBRARY_FILENAMES = `${eglDir}/50_mesa.json`;
    env.VK_DRIVER_FILES = info.igpuIcds.join(':');
    env.VK_ICD_FILENAMES = info.igpuIcds.join(':');
    if (info.intelIcds.length && info.hasIntelIhd)
        env.LIBVA_DRIVER_NAME = 'iHD';
    else if (info.intelIcds.length && info.hasIntelVa)
        env.LIBVA_DRIVER_NAME = 'i965';
    else if (!info.intelIcds.length && info.amdIcds.length && info.hasAmdVa)
        env.LIBVA_DRIVER_NAME = 'radeonsi';
    // Keep GStreamer's nvcodec/CUDA plugins from probing the NVIDIA dGPU and
    // opening /dev/nvidia* FDs when decoding videos on a hybrid laptop.
    env.CUDA_VISIBLE_DEVICES = '';
    // Prevent OBS Vulkan capture layer from hooking a hidden wallpaper surface.
    env.OBS_VKCAPTURE = '0';
    return env;
}

const SW_DECODER_PREFIXES = ['avdec_', 'openh264', 'vp8dec', 'vp9dec', 'dav1d', 'av1dec', 'theoradec', 'mpeg2dec'];
const HW_DECODER_PREFIXES = ['va', 'qsv', 'nv', 'v4l2', 'vulkan'];

/** Return true if a GStreamer video decoder factory name runs on the CPU. */
export function isSoftwareDecoderName(name) {
    const s = String(name ?? '').toLowerCase();
    return SW_DECODER_PREFIXES.some(p => s.startsWith(p));
}

/** Return true if a GStreamer video decoder factory name uses GPU hardware. */
export function isHardwareDecoderName(name) {
    const s = String(name ?? '').toLowerCase();
    return HW_DECODER_PREFIXES.some(p => s.startsWith(p)) && s.includes('dec');
}

/**
 * Exact union area of axis-aligned rectangles `{x, y, width, height}` clipped
 * to `bounds`. Used to detect when tiled or oversized floating windows occlude
 * a monitor even when none of them is individually maximized or fullscreen.
 */
export function unionArea(rects, bounds) {
    if (!rects?.length || !bounds || bounds.width <= 0 || bounds.height <= 0)
        return 0;
    const bx1 = bounds.x;
    const by1 = bounds.y;
    const bx2 = bx1 + bounds.width;
    const by2 = by1 + bounds.height;
    const clipped = [];
    const xs = [];
    for (const r of rects) {
        if (!r || r.width <= 0 || r.height <= 0)
            continue;
        const x1 = Math.max(bx1, r.x);
        const y1 = Math.max(by1, r.y);
        const x2 = Math.min(bx2, r.x + r.width);
        const y2 = Math.min(by2, r.y + r.height);
        if (x2 > x1 && y2 > y1) {
            clipped.push([x1, y1, x2, y2]);
            xs.push(x1, x2);
        }
    }
    if (!clipped.length)
        return 0;
    xs.sort((a, b) => a - b);
    let area = 0;
    for (let i = 0; i + 1 < xs.length; i++) {
        const x1 = xs[i];
        const x2 = xs[i + 1];
        if (x2 <= x1)
            continue;
        const ys = [];
        for (const [rx1, ry1, rx2, ry2] of clipped) {
            if (rx1 <= x1 && rx2 >= x2)
                ys.push([ry1, ry2]);
        }
        if (!ys.length)
            continue;
        ys.sort((a, b) => a[0] - b[0]);
        let yCovered = 0;
        let [curStart, curEnd] = ys[0];
        for (let j = 1; j < ys.length; j++) {
            const [s, e] = ys[j];
            if (s <= curEnd) {
                curEnd = Math.max(curEnd, e);
            } else {
                yCovered += curEnd - curStart;
                curStart = s;
                curEnd = e;
            }
        }
        yCovered += curEnd - curStart;
        area += (x2 - x1) * yCovered;
    }
    return area;
}

/**
 * Pick the monitor where a hidden renderer window should sit so Mutter keeps
 * delivering Wayland frame callbacks (`wl_surface.frame`) to it.
 *
 * Seating an entry on a *different* monitor of the same logical size (e.g.
 * placing a 1920x1200@1.0x left monitor's window onto a 1920x1200@1.33x right
 * monitor) causes Mutter's occlusion culling to stop frame callbacks whenever
 * the right monitor is covered, freezing the uncovered left monitor's clone.
 *
 * Priority among size-matching monitors:
 *   1. Monitors currently hosting a layer of this entry (fallback: any fitting).
 *   2. Not covered by a maximized/fullscreen window.
 *   3. Not nearly fully occluded (>= 95%) by tiled/floating windows.
 *   4. Highest display scale (sharpest rendering for shared entries).
 *   5. Lowest window overlap, then lowest monitor index.
 */
export function selectHomeMonitor(monitors, width, height, {
    layerMonitors = null,
    coverage = [],
    overlap = [],
} = {}) {
    const fitting = (monitors ?? []).filter(m => m && m.width === width && m.height === height);
    if (!fitting.length)
        return null;
    const active = layerMonitors instanceof Set ? layerMonitors : new Set(layerMonitors ?? []);
    const inLayers = active.size ? fitting.filter(m => active.has(m.index)) : [];
    const pool = inLayers.length ? inLayers : fitting;
    const isCovered = m => (coverage[m.index] ?? 'none') !== 'none';
    const isOccluded = m => (overlap[m.index] ?? 0) >= 0.95;
    pool.sort((a, b) => {
        const covDiff = Number(isCovered(a)) - Number(isCovered(b));
        if (covDiff !== 0)
            return covDiff;
        const occDiff = Number(isOccluded(a)) - Number(isOccluded(b));
        if (occDiff !== 0)
            return occDiff;
        const scaleDiff = (b.scale ?? 1) - (a.scale ?? 1);
        if (Math.abs(scaleDiff) > 1e-4)
            return scaleDiff;
        const ovDiff = (overlap[a.index] ?? 0) - (overlap[b.index] ?? 0);
        if (Math.abs(ovDiff) > 1e-4)
            return ovDiff;
        return a.index - b.index;
    });
    return pool[0];
}
