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

/**
 * Environment overrides that keep the wallpaper renderer on the integrated GPU
 * on hybrid (iGPU + NVIDIA dGPU) systems so a 24/7 wallpaper process never
 * wakes the dGPU out of RTD3 or forces cross-GPU DMA-BUF copies.
 * Returns an empty object on single-GPU or NVIDIA-only machines.
 */
export function rendererGpuEnv(mode, {
    eglDir = '/usr/share/glvnd/egl_vendor.d',
    vulkanDir = '/usr/share/vulkan/icd.d',
    driDir = '/dev/dri',
    exists = p => GLib.file_test(p, GLib.FileTest.EXISTS),
    listDir = dir => {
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
    },
} = {}) {
    const env = {};
    // Only pin to iGPU when both a Mesa EGL vendor and an NVIDIA vendor exist
    // AND multiple DRM render nodes are present (hybrid laptop / dual-GPU).
    const eglFiles = listDir(eglDir);
    const hasMesa = eglFiles.includes('50_mesa.json');
    const hasNvidiaEgl = eglFiles.some(n => n.includes('nvidia'));
    const renderNodes = listDir(driDir).filter(n => n.startsWith('renderD'));
    if (!hasMesa || !hasNvidiaEgl || renderNodes.length < 2)
        return env;

    const vkFiles = listDir(vulkanDir);
    // Prefer hardware iGPU Vulkan ICDs (intel, radeon/amd) over software (lvp) or nvidia.
    const igpuIcds = vkFiles
        .filter(n => n.endsWith('.json') && /intel|radeon|amd/i.test(n) && !/i686/.test(n))
        .sort()
        .map(n => `${vulkanDir}/${n}`);
    if (!igpuIcds.length)
        return env;

    env.__EGL_VENDOR_LIBRARY_FILENAMES = `${eglDir}/50_mesa.json`;
    env.VK_DRIVER_FILES = igpuIcds.join(':');
    env.VK_ICD_FILENAMES = igpuIcds.join(':');
    const hasIntelVa = exists('/usr/lib64/dri/iHD_drv_video.so') ||
        exists('/usr/lib/x86_64-linux-gnu/dri/iHD_drv_video.so');
    if (igpuIcds.some(p => /intel/i.test(p)) && hasIntelVa)
        env.LIBVA_DRIVER_NAME = 'iHD';
    // Keep GStreamer's nvcodec/CUDA plugins from probing the NVIDIA dGPU and
    // opening /dev/nvidia* FDs when decoding videos on a hybrid laptop.
    env.CUDA_VISIBLE_DEVICES = '';
    // Prevent OBS Vulkan capture layer from hooking a hidden wallpaper surface.
    env.OBS_VKCAPTURE = '0';
    return env;
}
