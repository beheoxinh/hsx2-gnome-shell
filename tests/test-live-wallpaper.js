// Pure-function tests of the video / animated wallpapers (headless-safe).
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    copyFor,
    decoderRanks,
    fitForStyle,
    gifInfo,
    kindFromHeader,
    mediaKind,
    pauseReason,
    posterFor,
} from '../lib/liveWallpaper/media.js';
import {
    BG_KEYS,
    LIVE_DECODER_OPTIONS,
    LIVE_PAUSE_OPTIONS,
    SOURCE_OPTIONS,
    computeUiState,
    describeLive,
    describeLockRow,
} from '../modules/alienware-desktop-enable-gnome@hsx2coder/background/constants.js';
import {scanFolderAsync} from '../modules/alienware-desktop-enable-gnome@hsx2coder/background/scanner.js';

function eq(got, want, what) {
    if (JSON.stringify(got) !== JSON.stringify(want))
        throw new Error(`${what}: ${JSON.stringify(got)} !== ${JSON.stringify(want)}`);
}

const bytes = (...parts) => {
    const out = [];
    for (const p of parts)
        out.push(...(typeof p === 'string' ? [...p].map(c => c.charCodeAt(0)) : p));
    while (out.length < 32)
        out.push(0);
    return new Uint8Array(out);
};
const pngChunk = (type, length = 0) => [0, 0, 0, length, ...[...type].map(c => c.charCodeAt(0)),
    ...new Array(length + 4).fill(0)];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const ENV = {
    screenOff: false, sleeping: false, onBattery: false, pauseOnBattery: true,
    locked: false, onLock: true, pauseMode: 'maximized', overview: false, coverage: ['none', 'none'],
};
const DESKTOP = [{monitor: 0, lock: false}];
const reason = (env, layers = DESKTOP) => pauseReason({...ENV, ...env}, layers);

export default [
    ['kind: video by name, any case', () => {
        for (const name of ['a.mp4', 'a.WEBM', '/x/y.z/b.MkV'])
            eq(kindFromHeader(name, null), 'video', name);
        eq(kindFromHeader('/x.mp4/picture.jpg', null), 'image', 'extension of a folder does not count');
    }],
    ['kind: animated or still, from the header', () => {
        eq(kindFromHeader('a.gif', bytes('GIF89a')), 'animation', 'gif');
        eq(kindFromHeader('a.webp', bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8X', [10, 0, 0, 0], [0x02])), 'animation', 'webp');
        eq(kindFromHeader('a.webp', bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8X', [10, 0, 0, 0], [0x10])), 'image', 'webp alpha only');
        eq(kindFromHeader('a.png', bytes(PNG, pngChunk('IHDR', 13), pngChunk('acTL', 8), pngChunk('IDAT'))), 'animation', 'apng');
        eq(kindFromHeader('a.png', bytes(PNG, pngChunk('IHDR', 13), pngChunk('IDAT'), pngChunk('acTL', 8))), 'image', 'png');
        eq(kindFromHeader('a.avif', bytes([0, 0, 0, 32], 'ftypavis')), 'animation', 'avif sequence');
        eq(kindFromHeader('a.avif', bytes([0, 0, 0, 32], 'ftypavif')), 'image', 'avif still');
        eq(kindFromHeader('a.gif', new Uint8Array(3)), 'image', 'truncated');
    }],
    ['gif: canvas and frame count from the block structure', () => {
        // 300x2 canvas, 4-colour table; two pictures, one with its own table,
        // a loop extension and a delay extension whose bytes look like markers
        const gif = new Uint8Array([
            ...[...'GIF89a'].map(c => c.charCodeAt(0)),
            0x2c, 0x01, 0x02, 0x00, 0x81, 0, 0, ...new Array(12).fill(0x2c),
            0x21, 0xff, 11, ...new Array(11).fill(0x21), 3, 1, 0, 0, 0,
            0x21, 0xf9, 4, 0x2c, 0x2c, 0x3b, 0, 0,
            0x2c, 0, 0, 0, 0, 0x2c, 0x01, 2, 0, 0x00, 2, 2, 0x2c, 0x3b, 0,
            0x2c, 0, 0, 0, 0, 0x2c, 0x01, 2, 0, 0x80, ...new Array(6).fill(0x3b), 2, 1, 0x2c, 0,
            0x3b,
        ]);
        eq(gifInfo(gif), {width: 300, height: 2, frames: 2}, 'gif');
        eq(gifInfo(gif.subarray(0, 40)).frames, 0, 'cut before the first picture');
        eq(gifInfo(new Uint8Array(20)), null, 'not a gif');
        eq(gifInfo(null), null, 'nothing');
    }],
    ['kind and poster: a missing file is a picture without a poster', () => {
        eq(mediaKind('/nonexistent/a.gif'), 'image', 'missing gif');
        eq(posterFor('/nonexistent/a.mp4'), null, 'no poster');
        eq(copyFor('/nonexistent/a.gif'), null, 'no copy');
    }],
    ['video copy of a GIF: named after the file and its contents', () => {
        const dir = GLib.dir_make_tmp('aw-copy-XXXXXX');
        const path = `${dir}/a.gif`;
        try {
            GLib.file_set_contents(path, 'one');
            const first = copyFor(path);
            eq([first.endsWith('.webm'), first === copyFor(path), posterFor(path).replace(/png$/, 'webm') === first],
                [true, true, true], 'stable');
            GLib.file_set_contents(path, 'longer');
            eq(copyFor(path) === first, false, 'a changed file gets a new copy');
        } finally {
            GLib.unlink(path);
            GLib.rmdir(dir);
        }
    }],
    ['fit follows the picture style', () => {
        eq(['zoom', 'scaled', 'stretched', 'centered', 'wallpaper'].map(fitForStyle),
            ['cover', 'contain', 'fill', 'scale-down', 'cover'], 'fit');
    }],
    ['pause: screen off, sleep and battery come first', () => {
        eq(reason({}), null, 'plays');
        eq(reason({screenOff: true}), 'screen-off', 'screen off');
        eq(reason({sleeping: true}), 'screen-off', 'sleep');
        eq(reason({onBattery: true}), 'battery', 'battery');
        eq(reason({onBattery: true, pauseOnBattery: false}), null, 'battery allowed');
    }],
    ['pause: covered desktop, by mode and monitor', () => {
        eq(reason({coverage: ['maximized', 'none']}), 'covered', 'maximized');
        eq(reason({coverage: ['maximized', 'none'], pauseMode: 'fullscreen'}), null, 'fullscreen mode');
        eq(reason({coverage: ['fullscreen', 'none'], pauseMode: 'fullscreen'}), 'covered', 'fullscreen');
        eq(reason({coverage: ['fullscreen', 'none'], pauseMode: 'never'}), null, 'never');
        eq(reason({coverage: ['maximized', 'none'], overview: true}), null, 'overview shows it');
        eq(reason({coverage: ['maximized', 'none']}, [...DESKTOP, {monitor: 1, lock: false}]), null, 'other monitor');
    }],
    ['pause: lock screen', () => {
        const lock = [{monitor: 0, lock: true}];
        eq(reason({}, lock), 'hidden', 'lock layer while unlocked');
        eq(reason({locked: true}), 'hidden', 'desktop layer while locked');
        eq(reason({locked: true}, lock), null, 'plays on the lock screen');
        eq(reason({locked: true, onLock: false}, lock), 'lock-still', 'still');
        eq(reason({locked: true, coverage: ['fullscreen']}, lock), null, 'windows do not cover the lock screen');
    }],
    ['decoder ranks', () => {
        const has = (mode, entry) => decoderRanks(mode).split(',').includes(entry);
        eq([has('auto', 'vaav1dec:MAX'), has('auto', 'nvh264dec:NONE')], [true, false], 'auto');
        eq([has('power-saving', 'vaav1dec:MAX'), has('power-saving', 'nvh264dec:NONE')], [true, true], 'power saving');
        eq([has('software', 'vaav1dec:NONE'), has('software', 'nvh264dec:NONE')], [true, true], 'software');
    }],
    ['settings: every option list matches the schema choices and default', () => {
        const dir = Gio.File.new_for_path('modules/alienware-desktop-enable-gnome@hsx2coder/schemas').get_path();
        const source = Gio.SettingsSchemaSource.new_from_directory(dir, Gio.SettingsSchemaSource.get_default(), false);
        const schema = source.lookup('org.gnome.shell.extensions.ding', true);
        for (const [key, options] of [
            [BG_KEYS.SOURCE, SOURCE_OPTIONS],
            [BG_KEYS.LIVE_PAUSE, LIVE_PAUSE_OPTIONS],
            [BG_KEYS.LIVE_DECODER, LIVE_DECODER_OPTIONS],
        ]) {
            const [type, values] = schema.get_key(key).get_range().recursiveUnpack();
            eq(type, 'enum', `${key} is limited`);
            eq(options.map(o => o.id).sort(), [...values].sort(), key);
        }
        for (const key of Object.values(BG_KEYS))
            eq(schema.has_key(key), true, key);
    }],
    ['settings rows: single file hides the slideshow', () => {
        const cfg = {enabled: true, multiMonitor: true, perMonitorFolders: true, autoChange: true};
        const folder = computeUiState(cfg);
        eq([folder.folderRowsVisible, folder.fileRowVisible, folder.rotationVisible, folder.finishVideoSensitive],
            [true, false, true, true], 'folder');
        const file = computeUiState({...cfg, singleFile: true});
        eq([file.folderRowsVisible, file.fileRowVisible, file.rotationVisible, file.monitorListVisible],
            [false, true, false, false], 'file');
        eq(computeUiState({...cfg, liveEnabled: false}).liveRowsSensitive, false, 'videos off');
    }],
    ['Now Playing text', () => {
        eq(describeLive(null, false), 'Turned off.', 'off');
        eq(describeLive({error: 'broken', items: []}, true), 'broken', 'error');
        eq(describeLive({error: '', items: []}, true), 'No video or animation on screen.', 'none');
        eq(describeLive({error: '', items: [{name: 'a.mp4', state: 'covered'}]}, true),
            'a.mp4: paused behind a window', 'paused');
    }],
    ['lock row: names the lock screen\'s own file', () => {
        eq(describeLockRow(''), 'Off: the lock screen shows one still frame.', 'follows the desktop');
        eq(describeLockRow('/home/u/Pictures/a.jpg').startsWith('The lock screen has its own file, a.jpg,'), true,
            'own file');
    }],
    // The desktop icons' module replaces global.get_window_actors() to leave out
    // the icons' windows. Looked up through it the videos were never put under
    // them, and one replaced the panels and icons of a whole screen.
    ['hub: finds the icon windows past the replaced window list', () => {
        const [, bytes] = GLib.file_get_contents('lib/liveWallpaper/hub.js');
        const source = new TextDecoder().decode(bytes);
        eq(/global\.get_window_actors\(\)\s*\./.test(source), false, 'reads the filtered list');
        eq(source.includes('global.display.list_all_windows()'), true, 'reads every window');
    }],
    // An opaque video window on top of a monitor for one frame goes straight to
    // the screen: the panels and icons flashed away at every click on the desktop.
    ['renderer: no user stylesheet can make its window opaque', () => {
        const [, bytes] = GLib.file_get_contents('lib/liveWallpaper/renderer.js');
        const source = new TextDecoder().decode(bytes);
        eq(source.includes('border-radius: 0 0 1px 0'), true, 'a corner is left open');
        eq(source.includes('Gtk.STYLE_PROVIDER_PRIORITY_USER + 1'), true, 'above the user\'s gtk.css');
    }],
    ['desktop icons: the videos go back under them as they are lowered', () => {
        const [, bytes] = GLib.file_get_contents(
            'modules/alienware-desktop-enable-gnome@hsx2coder/emulateX11WindowType.js');
        const source = new TextDecoder().decode(bytes);
        eq(/this\._window\.lower\(\);\s*keepVideosUnder\(\);/.test(source), true, 'raised');
        eq(/refreshState\(checkWorkspace\);\s*\}\s*keepVideosUnder\(\);/.test(source), true, 'refresh');
    }],
    ['scanner: videos only when asked', async () => {
        const dir = GLib.dir_make_tmp('aw-live-XXXXXX');
        const names = ['a.png', 'b.mp4', 'c.txt', 'd.webm'];
        for (const name of names)
            GLib.file_set_contents(`${dir}/${name}`, 'x');
        const list = async includeVideos => (await scanFolderAsync(dir, {includeVideos})).files
            .map(f => GLib.path_get_basename(f.path ?? f)).sort();
        try {
            eq(await list(false), ['a.png'], 'pictures');
            eq(await list(true), ['a.png', 'b.mp4', 'd.webm'], 'with videos');
        } finally {
            for (const name of names)
                GLib.unlink(`${dir}/${name}`);
            GLib.rmdir(dir);
        }
    }],
];
