// Unit and static-invariant tests for the Desktop Background Manager.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    BG_KEYS,
    clampIntervalSeconds,
    computeMenuState,
    computeUiState,
    describeSingleFile,
    expandFolderPath,
    formatDuration,
    isSupportedImage,
    parseMonitorFolders,
    serializeMonitorFolders,
} from '../modules/alienware-desktop-enable-gnome@hsx2coder/background/constants.js';
import {
    PlaylistEngine,
    computeNextDelaySeconds,
    shouldRunAutoTick,
} from '../modules/alienware-desktop-enable-gnome@hsx2coder/background/playlist.js';
import {
    FolderCatalog,
    MAX_TOTAL_WATCHES,
    scanFolderAsync,
} from '../modules/alienware-desktop-enable-gnome@hsx2coder/background/scanner.js';

const fail = msg => {
    throw new Error(msg);
};
const assert = (cond, msg) => {
    if (!cond)
        fail(msg || 'assertion failed');
};
const eq = (a, b, what) => {
    if (a !== b)
        fail(`${what}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
};

function makeSeededRng(seed = 123456789) {
    let s = seed >>> 0;
    return () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 0x100000000;
    };
}

function readText(relPath) {
    const [ok, bytes] = GLib.file_get_contents(relPath);
    assert(ok, `failed to read ${relPath}`);
    return new TextDecoder().decode(bytes);
}

function makeTempDir(prefix) {
    return GLib.dir_make_tmp(`${prefix}-XXXXXX`);
}

function touchFile(path, content = 'x') {
    GLib.file_set_contents(path, content);
}

function rmTree(path) {
    const file = Gio.File.new_for_path(path);
    if (!file.query_exists(null))
        return;
    const type = file.query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    if (type === Gio.FileType.DIRECTORY) {
        const enumerator = file.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        let info;
        while ((info = enumerator.next_file(null)) !== null)
            rmTree(GLib.build_filenamev([path, info.get_name()]));
        enumerator.close(null);
    }
    file.delete(null);
}

export default [
    ['constants: image filtering, path expansion, duration & monitor JSON', () => {
        assert(isSupportedImage('photo.JPG'), 'JPG supported');
        assert(isSupportedImage('art.webp'), 'webp supported');
        assert(isSupportedImage('pic.jxl'), 'jxl supported');
        assert(isSupportedImage('pic.avif'), 'avif supported');
        assert(!isSupportedImage('.hidden.jpg'), 'hidden file rejected');
        assert(!isSupportedImage('slideshow.xml'), 'xml rejected');
        assert(!isSupportedImage('notes.txt', 'text/plain'), 'txt rejected');

        eq(expandFolderPath('~/Pictures/', '/home/tester'), '/home/tester/Pictures', 'tilde trim');
        eq(expandFolderPath('$HOME/Wallpapers', '/home/tester'), '/home/tester/Wallpapers', '$HOME');
        eq(expandFolderPath('file:///tmp/my%20walls/'), '/tmp/my walls', 'file uri');
        eq(expandFolderPath('   '), '', 'blank path');

        eq(clampIntervalSeconds(3), 10, 'min clamp');
        eq(clampIntervalSeconds(999999), 86400, 'max clamp');
        eq(formatDuration(45), '45 sec', 'sec format');
        eq(formatDuration(300), '5 min', 'min format');
        eq(formatDuration(3690), '1 hr 1 min 30 sec', 'hr min sec format');

        const parsed = parseMonitorFolders('{"HDMI-1": "/a/b", "DP-1": "", "bad": 123}');
        eq(Object.keys(parsed).length, 1, 'empty and non-string entries dropped');
        eq(parsed['HDMI-1'], '/a/b', 'valid connector kept');
        eq(parseMonitorFolders('not-json')['HDMI-1'], undefined, 'malformed JSON safe');
        eq(serializeMonitorFolders({'DP-1': ' /x ', 'HDMI-1': '/a', empty: ' '}), '{"DP-1":"/x","HDMI-1":"/a"}', 'deterministic serialize');
        eq(Object.keys(BG_KEYS).length, 24, '24 schema keys');
    }],

    ['constants: UI enable/disable sensitivity & context menu visibility matrix', () => {
        const disabled = computeUiState({enabled: false, multiMonitor: true, perMonitorFolders: true, autoChange: true}, {canAdvance: true, customIntervalSelected: true});
        eq(disabled.masterEnabled, false, 'master off');
        eq(disabled.nextButtonSensitive, false, 'next disabled when master off');
        eq(disabled.pauseButtonSensitive, false, 'pause disabled when master off');
        eq(disabled.imageSourceSensitive, false, 'source disabled when master off');
        eq(disabled.monitorListVisible, true, 'list keeps structural visibility');
        eq(disabled.monitorListSensitive, false, 'monitor list insensitive when master off');
        eq(disabled.slideshowControlsSensitive, false, 'slideshow controls insensitive when master off');
        eq(disabled.contextNextSensitive, false, 'context toggle insensitive when master off');

        const singleManual = computeUiState({enabled: true, multiMonitor: false, perMonitorFolders: true, autoChange: false}, {canAdvance: true, customIntervalSelected: false});
        eq(singleManual.nextButtonSensitive, true, 'next enabled');
        eq(singleManual.pauseButtonSensitive, false, 'pause disabled in manual mode');
        eq(singleManual.nextScopeSensitive, false, 'nextScope disabled in single monitor');
        eq(singleManual.perMonitorFoldersSensitive, false, 'perMonitor disabled in single monitor');
        eq(singleManual.monitorListVisible, false, 'monitor list hidden in single monitor');
        eq(singleManual.slideshowControlsSensitive, false, 'interval/fullscreen disabled when autoChange off');
        eq(singleManual.customIntervalVisible, false, 'custom spin hidden on preset');
        eq(singleManual.contextNextSensitive, true, 'context toggle sensitive when master on');

        const multiCustom = computeUiState({enabled: true, multiMonitor: true, perMonitorFolders: true, autoChange: true}, {canAdvance: false, customIntervalSelected: true});
        eq(multiCustom.nextButtonSensitive, false, 'next insensitive when no advanceable images');
        eq(multiCustom.pauseButtonSensitive, true, 'pause enabled');
        eq(multiCustom.nextScopeSensitive, true, 'nextScope enabled in multi monitor');
        eq(multiCustom.monitorListVisible, true, 'monitor list visible');
        eq(multiCustom.monitorListSensitive, true, 'monitor list sensitive');
        eq(multiCustom.customIntervalVisible, true, 'custom spin visible');

        eq(computeMenuState({backgroundEnabled: false, contextNextEnabled: true, canAdvance: true}).visible, false, 'menu hidden when bg off');
        eq(computeMenuState({backgroundEnabled: true, contextNextEnabled: false, canAdvance: true}).visible, false, 'menu hidden when toggle off');
        const menuNoImg = computeMenuState({backgroundEnabled: true, contextNextEnabled: true, canAdvance: false});
        eq(menuNoImg.visible, true, 'menu visible when enabled');
        eq(menuNoImg.sensitive, false, 'menu insensitive when no images');
        const menuReady = computeMenuState({backgroundEnabled: true, contextNextEnabled: true, canAdvance: true});
        eq(menuReady.visible && menuReady.sensitive, true, 'menu active when ready');
    }],

    ['playlist: shuffle bag no-repeat full cycle & anti-back-to-back boundary', () => {
        const files = ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg'].map((name, i) => ({
            path: `/walls/${name}`, name, mtime: 100 + i,
        }));
        const engine = new PlaylistEngine({order: 'shuffle', rng: makeSeededRng(42)});
        engine.setFolderFiles('/walls', files);
        const specs = [{slotKey: 'shared', folderPath: '/walls'}];
        engine.syncSlots(specs);

        const seen = [engine.getAssignment('shared')];
        for (let i = 0; i < 3; i++) {
            engine.advance(['shared'], specs);
            seen.push(engine.getAssignment('shared'));
        }
        eq(new Set(seen).size, 4, 'all 4 images shown before any repeat');

        const prevLast = seen[seen.length - 1];
        engine.advance(['shared'], specs);
        assert(engine.getAssignment('shared') !== prevLast, 'no immediate repeat across refill boundary');
    }],

    ['playlist: multi-monitor distinct assignment on shared folder & per-monitor fallback', () => {
        const sharedFiles = ['1.png', '2.png', '3.png', '4.png'].map((name, i) => ({
            path: `/shared/${name}`, name, mtime: i,
        }));
        const customFiles = ['x.png', 'y.png'].map((name, i) => ({
            path: `/hdmi/${name}`, name, mtime: i,
        }));
        const engine = new PlaylistEngine({order: 'shuffle', rng: makeSeededRng(7)});
        engine.setFolderFiles('/shared', sharedFiles);
        engine.setFolderFiles('/hdmi', customFiles);

        const sharedSpecs = [
            {slotKey: 'HDMI-1', folderPath: '/shared'},
            {slotKey: 'eDP-1', folderPath: '/shared'},
            {slotKey: 'DP-1', folderPath: '/shared'},
        ];
        engine.syncSlots(sharedSpecs);
        const initial = sharedSpecs.map(s => engine.getAssignment(s.slotKey));
        eq(new Set(initial).size, 3, '3 monitors get 3 distinct images from shared folder');

        // Advance single monitor: must remain distinct from the other 2 monitors.
        engine.advance(['HDMI-1'], sharedSpecs);
        const afterSingle = sharedSpecs.map(s => engine.getAssignment(s.slotKey));
        eq(new Set(afterSingle).size, 3, 'advancing 1 monitor keeps all 3 distinct');
        assert(afterSingle[0] !== initial[0], 'HDMI-1 changed image');
        eq(afterSingle[1], initial[1], 'eDP-1 kept image');
        eq(afterSingle[2], initial[2], 'DP-1 kept image');

        // Per-monitor custom folder + fallback to /shared
        const mixedSpecs = [
            {slotKey: 'HDMI-1', folderPath: '/hdmi'},
            {slotKey: 'eDP-1', folderPath: '/shared'},
        ];
        engine.syncSlots(mixedSpecs);
        assert(engine.getAssignment('HDMI-1').startsWith('/hdmi/'), 'HDMI-1 uses custom folder');
        assert(engine.getAssignment('eDP-1').startsWith('/shared/'), 'eDP-1 uses default fallback');
    }],

    ['constants: status of the single file source', () => {
        eq(describeSingleFile('', false, true), 'Choose a picture or video below.', 'nothing picked');
        eq(describeSingleFile('~/gone.mp4', false, true), 'File not found: ~/gone.mp4', 'missing');
        eq(describeSingleFile('a.mp4', true, true), 'Showing a.mp4', 'video');
        assert(describeSingleFile('a.mp4', true, false).includes('is off'), 'video with videos off');
        eq(describeSingleFile('a.gif', true, false), 'Showing a.gif', 'a GIF still shows its first frame');
        eq(describeSingleFile('notes.txt', true, true), 'Not a picture or video: notes.txt', 'unsupported');
    }],

    ['playlist: a monitor plugged in again shows what it showed', () => {
        const files = ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg'].map((name, i) => ({path: `/walls/${name}`, name, mtime: i}));
        const two = [{slotKey: 'HDMI-1', folderPath: '/walls'}, {slotKey: 'eDP-1', folderPath: '/walls'}];
        for (const changeOnStartup of [false, true]) {
            const engine = new PlaylistEngine({order: 'shuffle', rng: makeSeededRng(5)});
            engine.setFolderFiles('/walls', files);
            const saved = {savedAssignments: {'eDP-1': '/walls/a.jpg'}, changeOnStartup};
            engine.syncSlots(two, saved);
            engine.advance(['eDP-1'], two);
            const shown = engine.getAssignment('eDP-1');
            engine.syncSlots([two[0]], saved);
            eq(engine.getAssignment('eDP-1'), null, 'unplugged');
            engine.syncSlots(two, saved);
            eq(engine.getAssignment('eDP-1'), shown, `back, changeOnStartup=${changeOnStartup}`);
        }
        // gone from the folder meanwhile: another one
        const engine = new PlaylistEngine({order: 'name-asc'});
        engine.setFolderFiles('/walls', files);
        engine.syncSlots(two);
        const shown = engine.getAssignment('eDP-1');
        engine.syncSlots([two[0]]);
        engine.setFolderFiles('/walls', files.filter(f => f.path !== shown));
        engine.syncSlots(two);
        assert(engine.getAssignment('eDP-1') && engine.getAssignment('eDP-1') !== shown, 'replaced');
    }],

    ['playlist: sorting, dynamic deletion, corrupt quarantine & startup restore', () => {
        const files = [
            {path: '/dir/img2.jpg', name: 'img2.jpg', mtime: 20},
            {path: '/dir/img10.jpg', name: 'img10.jpg', mtime: 50},
            {path: '/dir/img1.jpg', name: 'img1.jpg', mtime: 30},
        ];
        const engine = new PlaylistEngine({order: 'name-asc'});
        engine.setFolderFiles('/dir', files);
        eq(engine.getUsableFiles('/dir').map(f => f.name).join(','), 'img1.jpg,img2.jpg,img10.jpg', 'natural name-asc sort');

        engine.setOrder('name-desc');
        eq(engine.getUsableFiles('/dir').map(f => f.name).join(','), 'img10.jpg,img2.jpg,img1.jpg', 'name-desc sort');

        engine.setOrder('mtime-desc');
        eq(engine.getUsableFiles('/dir').map(f => f.name).join(','), 'img10.jpg,img1.jpg,img2.jpg', 'mtime-desc sort');

        // Startup restore when changeOnStartup=false vs advance when true
        const specs = [{slotKey: 'shared', folderPath: '/dir'}];
        engine.syncSlots(specs, {savedAssignments: {shared: '/dir/img2.jpg'}, changeOnStartup: false});
        eq(engine.getAssignment('shared'), '/dir/img2.jpg', 'restored saved wallpaper');

        const fresh = new PlaylistEngine({order: 'name-asc'});
        fresh.setFolderFiles('/dir', files);
        fresh.syncSlots(specs, {savedAssignments: {shared: '/dir/img2.jpg'}, changeOnStartup: true});
        eq(fresh.getAssignment('shared'), '/dir/img1.jpg', 'changeOnStartup skips saved assignment');

        // Corrupt image quarantine
        fresh.markBad('/dir/img1.jpg');
        eq(fresh.getAssignment('shared'), null, 'bad image cleared from assignment');
        fresh.syncSlots(specs);
        eq(fresh.getAssignment('shared'), '/dir/img2.jpg', 'moved to next valid image');

        // File deletion reconciliation
        const invalidated = fresh.setFolderFiles('/dir', [files[0], files[1]]);
        eq(invalidated, false, 'still-existing assignment preserved');
        const invalidated2 = fresh.setFolderFiles('/dir', [files[1]]);
        eq(invalidated2, true, 'deleted assignment detected');
    }],

    ['playlist: idle gating & monotonic deadline calculation', () => {
        const base = {
            enabled: true, autoChange: true, paused: false,
            locked: false, shieldActive: false, monitorsOff: false,
            fullscreen: false, pauseFullscreen: true, monitorCount: 2,
        };
        assert(shouldRunAutoTick(base), 'runs when active and unblocked');
        assert(!shouldRunAutoTick({...base, enabled: false}), 'stops when disabled');
        assert(!shouldRunAutoTick({...base, autoChange: false}), 'stops when manual');
        assert(!shouldRunAutoTick({...base, paused: true}), 'stops when paused');
        assert(!shouldRunAutoTick({...base, locked: true}), 'stops when locked');
        assert(!shouldRunAutoTick({...base, shieldActive: true}), 'stops when shield active');
        assert(!shouldRunAutoTick({...base, monitorsOff: true}), 'stops when DPMS off');
        assert(!shouldRunAutoTick({...base, fullscreen: true, pauseFullscreen: true}), 'stops during fullscreen when guard on');
        assert(shouldRunAutoTick({...base, fullscreen: true, pauseFullscreen: false}), 'runs during fullscreen when guard off');
        assert(!shouldRunAutoTick({...base, monitorCount: 0}), 'stops with 0 monitors');

        eq(computeNextDelaySeconds(100_000_000, 0, 300), 300, 'unset due returns interval');
        eq(computeNextDelaySeconds(100_000_000, 95_000_000, 300), 0, 'overdue returns 0');
        eq(computeNextDelaySeconds(100_000_000, 145_200_000, 300), 46, 'rounds up remaining seconds');
        eq(computeNextDelaySeconds(100_000_000, 999_000_000, 300), 300, 'clamped to interval');
    }],

    ['scanner: async scan, subfolder recursion, hidden skip & symlink loop protection', async () => {
        const tmp = makeTempDir('alienware-bg-scan');
        try {
            const sub = GLib.build_filenamev([tmp, 'sub']);
            const hiddenDir = GLib.build_filenamev([tmp, '.hidden']);
            GLib.mkdir_with_parents(sub, 0o755);
            GLib.mkdir_with_parents(hiddenDir, 0o755);

            touchFile(GLib.build_filenamev([tmp, 'a.jpg']));
            touchFile(GLib.build_filenamev([tmp, 'b.png']));
            touchFile(GLib.build_filenamev([tmp, '.dot.jpg']));
            touchFile(GLib.build_filenamev([tmp, 'anim.xml']));
            touchFile(GLib.build_filenamev([tmp, 'readme.txt']));
            touchFile(GLib.build_filenamev([sub, 'c.webp']));
            touchFile(GLib.build_filenamev([hiddenDir, 'secret.jpg']));

            // Create circular symlink sub/loop -> tmp
            const loopLink = Gio.File.new_for_path(GLib.build_filenamev([sub, 'loop']));
            loopLink.make_symbolic_link(tmp, null);

            const flat = await scanFolderAsync(tmp, {includeSubfolders: false});
            eq(flat.error, null, 'flat scan succeeds');
            eq(flat.files.map(f => f.name).sort().join(','), 'a.jpg,b.png', 'flat scan finds only visible images');

            const deep = await scanFolderAsync(tmp, {includeSubfolders: true});
            eq(deep.error, null, 'recursive scan succeeds despite symlink loop');
            eq(deep.files.map(f => f.name).sort().join(','), 'a.jpg,b.png,c.webp', 'recursive finds sub image without duplicating loop');

            const cancelled = new Gio.Cancellable();
            cancelled.cancel();
            const cRes = await scanFolderAsync(tmp, {includeSubfolders: true, cancellable: cancelled});
            eq(cRes.error, 'cancelled', 'cancelled scan stops cleanly');

            const missing = await scanFolderAsync(GLib.build_filenamev([tmp, 'missing']));
            eq(missing.error, 'missing', 'missing folder reported');
        } finally {
            rmTree(tmp);
        }
    }],

    ['playlist: lock-handoff preserves pending unscanned assignments, sort cache & prune', () => {
        const engine = new PlaylistEngine({order: 'name-asc'});
        engine.importState({
            order: 'name-asc',
            assignments: {'HDMI-1': '/w/b.jpg', 'eDP-1': '/w/a.jpg'},
            queues: {'/old': ['/old/z.jpg']},
        });

        const specs = [
            {slotKey: 'HDMI-1', folderPath: '/w'},
            {slotKey: 'eDP-1', folderPath: '/w'},
        ];

        // While async folder scan is still in flight (!hasCatalog), assignments MUST stay intact.
        eq(engine.hasCatalog('/w'), false, 'catalog not yet scanned');
        const beforeScan = engine.syncSlots(specs);
        eq(beforeScan.changedSlots.length, 0, 'unscanned folder keeps parked assignments');
        eq(engine.getAssignment('HDMI-1'), '/w/b.jpg', 'HDMI-1 preserved across lock');
        eq(engine.getAssignment('eDP-1'), '/w/a.jpg', 'eDP-1 preserved across lock');

        // Once scan completes with both files present, assignments stay intact without redraw.
        const files = [
            {path: '/w/a.jpg', name: 'a.jpg', mtime: 1},
            {path: '/w/b.jpg', name: 'b.jpg', mtime: 2},
            {path: '/w/c.jpg', name: 'c.jpg', mtime: 3},
        ];
        engine.setFolderFiles('/w', files);
        eq(engine.hasCatalog('/w'), true, 'catalog now populated');
        const afterScan = engine.syncSlots(specs);
        eq(afterScan.changedSlots.length, 0, 'existing assignments stay intact after scan');
        eq(engine.getAssignment('HDMI-1'), '/w/b.jpg', 'HDMI-1 still b.jpg');

        // Sort cache consistency + pruneFolders
        const cachedRef = engine.getUsableFiles('/w');
        assert(engine.getUsableFiles('/w') === cachedRef, 'getUsableFiles returns cached sorted array');
        engine.pruneFolders(['/w']);
        eq(engine.exportState().queues['/old'], undefined, 'stale folder pruned from queues');

        // changeOnStartup skips saved assignment even if it happens to be first in order
        const startup = new PlaylistEngine({order: 'name-asc'});
        startup.setFolderFiles('/w', files);
        startup.syncSlots([{slotKey: 'shared', folderPath: '/w'}], {
            savedAssignments: {shared: '/w/a.jpg'},
            changeOnStartup: true,
        });
        assert(startup.getAssignment('shared') !== '/w/a.jpg', 'changeOnStartup avoids repeating previous session wallpaper');
    }],

    ['playlist: saved state never overrides the order setting', () => {
        const engine = new PlaylistEngine({order: 'name-asc'});
        engine.importState({
            order: 'shuffle',
            assignments: {shared: '/w/a.jpg'},
            queues: {'/w': ['/w/c.jpg']},
            cursors: {'/w': 2},
        });
        eq(engine.order, 'name-asc', 'order stays the configured one');
        eq(engine.getAssignment('shared'), '/w/a.jpg', 'wallpaper restored');
        eq(Object.keys(engine.exportState().queues).length, 0, 'queue of the other order dropped');
        eq(Object.keys(engine.exportState().cursors).length, 0, 'cursor of the other order dropped');
    }],

    ['playlist: advancing during a scan keeps what is shown', () => {
        const engine = new PlaylistEngine({order: 'name-asc'});
        engine.importState({assignments: {shared: '/w/a.jpg'}});
        const {changedSlots} = engine.advance(['shared'], [{slotKey: 'shared', folderPath: '/w'}]);
        eq(changedSlots.length, 0, 'nothing changed');
        eq(engine.getAssignment('shared'), '/w/a.jpg', 'still assigned');
    }],

    ['scanner: FolderCatalog global watch cap & premature CHANGED ignore', () => {
        eq(MAX_TOTAL_WATCHES, 64, 'global watch cap is 64');
        const catalog = new FolderCatalog(() => {});
        catalog.setFolders(['/nonexistent-test-a', '/nonexistent-test-b'], true);
        catalog.destroy();
    }],

    ['static invariants: zero sync scan, zero BackgroundCache.monitorFile, clean lock/disable & no icon rebuilds', () => {
        const controllerSrc = readText('modules/alienware-desktop-enable-gnome@hsx2coder/background/controller.js');
        const scannerSrc = readText('modules/alienware-desktop-enable-gnome@hsx2coder/background/scanner.js');
        const desktopMgrSrc = readText('modules/alienware-desktop-enable-gnome@hsx2coder/app/desktopManager.js');
        const extSrc = readText('modules/alienware-desktop-enable-gnome@hsx2coder/extension.js');
        const prefsPageSrc = readText('modules/alienware-desktop-enable-gnome@hsx2coder/background/prefsPage.js');

        assert(!scannerSrc.includes('enumerate_children('), 'scanner must not use sync enumerate_children');
        assert(scannerSrc.includes('Gio.FileMonitorEvent.CHANGED'), 'scanner ignores mid-write CHANGED events');
        assert(!controllerSrc.includes('monitorFile('), 'controller must never call GNOME BackgroundCache.monitorFile');
        assert(!controllerSrc.includes('this._onLoaded') && !controllerSrc.includes('this._onLoadFailed'),
            'ManagedBackground stores no closure callbacks');
        assert(controllerSrc.includes('advanceConnector('), 'controller supports connector-targeted advance');
        assert(controllerSrc.includes('this._lastPublishedStatus'), 'controller deduplicates D-Bus status updates');
        assert(controllerSrc.includes('uninstallBackgroundPatch()'), 'controller restores prototype on disable');
        assert(controllerSrc.includes('parkBackgroundForLock('), 'controller parks state cleanly on lock');
        assert(controllerSrc.includes('revertAnyManagedBackgrounds()'), 'controller reverts to GNOME stock wallpaper on disable');
        assert(extSrc.includes('backgroundController?.disable({locked: _isScreenLocked()})'), 'extension passes locked flag to controller disable');
        assert(extSrc.includes('nextBackgroundConnector'), 'extension exports nextBackgroundConnector D-Bus action');
        assert(prefsPageSrc.includes('nextBackgroundConnector') && prefsPageSrc.includes('this._runtimeStatus?.enabled'),
            'prefsPage uses connector action and skips duplicate scans when runtime is active');
        assert(desktopMgrSrc.includes("key.startsWith('background-')") && desktopMgrSrc.includes("key.startsWith('context-')"),
            'desktopManager skips desktop icon rebuild for background-* and context-* keys');
        assert(desktopMgrSrc.includes("status.monitors?.find(m => m.index === this._contextMenuMonitor)"),
            'desktopManager checks clicked monitor count in current-monitor scope');
    }],
];
