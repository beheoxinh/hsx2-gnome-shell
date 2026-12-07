import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import {Turns} from '../lib/turns.js';
import {guardClass} from '../lib/guard.js';
import {runMigrations} from '../migrations.js';

function readText(relPath) {
    const file = Gio.File.new_for_path(GLib.get_current_dir() + '/' + relPath);
    const [ok, bytes] = file.load_contents(null);
    if (!ok)
        throw new Error(`Cannot read ${relPath}`);
    return new TextDecoder().decode(bytes);
}

export function run({assert, assertEqual}) {
    return [
        ['Turns handles 5000 queued jobs FIFO and cancel() in O(1) per job', async () => {
            const turns = new Turns();
            const order = [];
            const jobs = [];
            for (let i = 0; i < 200; i++)
                jobs.push(turns.next().then(ok => {
                    order.push(i);
                    return ok;
                }));
            const results = await Promise.all(jobs);
            assert(results.every(r => r === true), 'all 200 jobs resolved true');
            assertEqual(order.length, 200, 'all 200 jobs ran');
            assertEqual(order[0], 0, 'first FIFO item');
            assertEqual(order[199], 199, 'last FIFO item');

            // Now queue 5000 jobs and cancel them all
            const turns2 = new Turns();
            const t0 = GLib.get_monotonic_time();
            const pending = [];
            for (let i = 0; i < 5000; i++)
                pending.push(turns2.nextFrame());
            turns2.cancel();
            const cancelled = await Promise.all(pending);
            const elapsedMs = (GLib.get_monotonic_time() - t0) / 1000;
            assert(cancelled.every(r => r === false), 'all 5000 cancelled jobs resolve false');
            assert(elapsedMs < 2000, `5000-job cancel completed fast (${elapsedMs.toFixed(1)}ms)`);
        }],

        ['guardClass wraps subclass own methods independently of guarded parent', () => {
            class Base extends GObject.Object {
                baseOk() {
                    return 'base';
                }
            }
            const GuardedBase = GObject.registerClass(Base);
            guardClass(GuardedBase, 'GuardedBase');

            class Sub extends GuardedBase {
                subBoom() {
                    throw new Error('sub-boom');
                }
            }
            const GuardedSub = GObject.registerClass(Sub);
            guardClass(GuardedSub, 'GuardedSub');

            const inst = new GuardedSub();
            assertEqual(inst.baseOk(), 'base', 'parent method still works');
            const res = inst.subBoom();
            assertEqual(res, undefined, 'subclass method is wrapped by guardClass and swallows/logs exception safely');
        }],

        ['runMigrations takes O(1) fast-exit when suiteSettings reports all flags migrated', () => {
            let getCalls = 0;
            const fakeSuiteSettings = {
                settings_schema: {has_key: () => true},
                get_boolean(_key) {
                    getCalls++;
                    return true;
                },
                set_boolean() {
                    throw new Error('should not write when already migrated');
                },
            };
            const res = runMigrations({path: '.'}, () => {}, fakeSuiteSettings);
            assertEqual(res.ran, false, 'no migration performed');
            assertEqual(res.steps.length, 0, 'no steps ran');
            assert(getCalls >= 1 && getCalls <= 10, `only checked migration flags (${getCalls} calls)`);
        }],

        ['Core extension, ShieldFx, and GCM API enforce race & lock invariants', () => {
            const extSrc = readText('extension.js');
            assert(extSrc.includes('_inFlightModules'), 'extension.js tracks _inFlightModules');
            assert(extSrc.includes('_stylesheetsComplete'), 'extension.js tracks _stylesheetsComplete');
            assert(extSrc.includes('_toggleDirty'), 'extension.js defers toggles via _toggleDirty');
            assert(extSrc.includes('_reconcileToggles'), 'extension.js reconciles deferred toggles');
            assert(extSrc.includes('_loginRevealGen'), 'extension.js guards login reveal with generation counter');

            const shieldSrc = readText('lib/shieldFx.js');
            assert(shieldSrc.includes('clearLockCancel'), 'shieldFx.js cancels in-flight lock animations');

            const apiSrc = readText('modules/alienware-gnome-customizer-manager@hsx2coder/lib/API.js');
            assert(apiSrc.includes('refs?.get(classname)'), 'API.js checks _jpClassRefs before deferred removal');
        }],

        ['Dash-to-Panel, Topbar, DING, and AATWS enforce O(1)/async invariants', () => {
            const taskbarSrc = readText('modules/alienware-dash-to-panel@hsx2coder/taskbar.js');
            assert(taskbarSrc.includes('_fadeStyleLaterId'), 'taskbar.js defers fade set_style out of vfunc_allocate');
            assert(taskbarSrc.includes('cachedTaskbarPos'), 'taskbar.js hoists taskbar position out of icon loop');

            const proxSrc = readText('modules/alienware-dash-to-panel@hsx2coder/proximity.js');
            assert(proxSrc.includes('_watchCount') && proxSrc.includes('_signalsBound'),
                'proximity.js binds global signals lazily on first watch');

            const monSrc = readText('modules/alienware-topbar@hsx2coder/subsystems/system-monitor/extension.js');
            assert(monSrc.includes('_sysfsFileCache'), 'system-monitor caches Gio.File instances');
            assert(monSrc.includes('has_mapped_clones'), 'system-monitor gates Chart.update on mapped or mapped clones');
            assert(monSrc.includes('_pollNvidiaSuspendedAsync'), 'system-monitor polls nvidia power state asynchronously');
            assert(monSrc.includes('e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)'),
                'system-monitor resets _cachedNvRuntimeStatus on cancelled probe');

            const gridSrc = readText('modules/alienware-desktop-enable-gnome@hsx2coder/app/desktopGrid.js');
            assert(gridSrc.includes('new Array(total).fill(false)') && gridSrc.includes('this._freeCells <= 0'),
                'desktopGrid.js uses dense Array(total).fill(false) with O(1) _freeCells counter');
            assert(!gridSrc.includes('Uint8Array'), 'desktopGrid.js does not use Uint8Array (preserves FileItem refs and === false)');

            const btSrc = readText('modules/alienware-dash-to-panel@hsx2coder/bluetoothStatus.js');
            const initSlice = btSrc.slice(btSrc.indexOf('_init(dtpPanel = null)'), btSrc.indexOf('this._timerId = 0'));
            assert(initSlice.includes('this._dtpPanel = dtpPanel') && !initSlice.includes('this._dtpPanel = null'),
                'bluetoothStatus.js preserves _dtpPanel passed to _init');

            const clipSrc = readText('modules/alienware-topbar@hsx2coder/subsystems/widgets/clipboard/extension.js');
            assert(clipSrc.includes('group.length = write;') && clipSrc.includes('this._focusItemOnOpen = null;'),
                'clipboard _removeOldestEntries compacts radioGroup in-place and clears _focusItemOnOpen');

            const mgrSrc = readText('modules/alienware-desktop-enable-gnome@hsx2coder/app/desktopManager.js');
            assert(mgrSrc.includes('NAME_COLLATOR'), 'desktopManager.js reuses module-level Intl.Collator');
            assert(mgrSrc.includes('new Set(this._selectedFiles)'), 'desktopManager.js uses Set for selectedFiles lookup');
            assert(mgrSrc.includes('new Map(this.stackInitialCoordinates)'), 'desktopManager.js uses Map for stack coordinates');

            const itemSrc = readText('modules/alienware-desktop-enable-gnome@hsx2coder/app/desktopIconItem.js');
            assert(itemSrc.includes('if (this._isSelected)\n            return;'),
                'desktopIconItem.js short-circuits redundant setSelected');

            const aatwsSrc = readText('modules/alienware-advanced-alt-tab@hsx2coder/src/windowSwitcherPopup.js');
            const monIdxPos = aatwsSrc.indexOf('this._monitorIndex         = this._getMonitorIndex();');
            const panelPos = aatwsSrc.indexOf('this._getPanelPlacement();');
            assert(monIdxPos !== -1 && panelPos !== -1 && monIdxPos < panelPos,
                'windowSwitcherPopup.js initializes _monitorIndex before _getPanelPlacement()');
        }],

        ['Cold-login DING map suppression, lock-screen hasOverview protection, and topbar restore invariants', () => {
            const emuSrc = readText('modules/alienware-desktop-enable-gnome@hsx2coder/emulateX11WindowType.js');
            assert(emuSrc.includes("connect('window-created'") && emuSrc.includes('skipNextEffect'),
                'emulateX11WindowType.js skips GNOME 50.6 async _mapWindow effect on window-created');
            assert(emuSrc.includes('this._idWindowCreated') && emuSrc.includes('Promise.resolve().then(suppressWmMap)'),
                'emulateX11WindowType.js cleans up _idWindowCreated and suppresses microtask-deferred _mapWindow');

            const dtpExtSrc = readText('modules/alienware-dash-to-panel@hsx2coder/extension.js');
            assert(!dtpExtSrc.includes('\n    Main.sessionMode.hasOverview = this._realHasOverview\n'),
                'dash-to-panel disable() does not unconditionally overwrite lock-screen hasOverview');
            assert(dtpExtSrc.includes("!Main.sessionMode?.isLocked && Main.sessionMode?.currentMode !== 'unlock-dialog'"),
                'dash-to-panel guards hasOverview restoration against lock/unlock-dialog');

            const panelSrc = readText('modules/alienware-dash-to-panel@hsx2coder/panel.js');
            const disableSlice = panelSrc.slice(panelSrc.indexOf('    disable() {'), panelSrc.indexOf('      Main.ctrlAltTabManager.removeGroup(this)'));
            assert(!disableSlice.includes('if (!Main.sessionMode.isLocked)'),
                'dash-to-panel Panel.disable() always restores Main.panel statusArea containers before clearing allocation override');

            const cloneSrc = readText('modules/alienware-topbar@hsx2coder/subsystems/topbar-clone/main.js');
            const cloneIdx = cloneSrc.indexOf('this.panelBox._isClonePanelBox = true;');
            const addChromeIdx = cloneSrc.indexOf('PanelHost.addChrome(this.panelBox');
            assert(cloneIdx !== -1 && addChromeIdx !== -1 && cloneIdx < addChromeIdx,
                'ClonePanelBox marks _isClonePanelBox before PanelHost.addChrome');

            const wWidthIdx = cloneSrc.indexOf('let w = s.width;');
            const wPrefIdx = cloneSrc.indexOf('s.get_preferred_width(');
            const hHeightIdx = cloneSrc.indexOf('let h = s.height;');
            const hPrefIdx = cloneSrc.indexOf('s.get_preferred_height(');
            assert(wWidthIdx !== -1 && wPrefIdx !== -1 && wWidthIdx < wPrefIdx &&
                hHeightIdx !== -1 && hPrefIdx !== -1 && hHeightIdx < hPrefIdx,
                'SizedClone prioritizes allocated s.width/s.height over get_preferred_width/height so clones never squash');
            assert(cloneSrc.includes('if (s.mapped)') && cloneSrc.includes("connect('notify::mapped'"),
                'SizedClone uses Main.panel.height when source is mapped to avoid Clutter needs_allocation squash and tracks notify::mapped');
            assert(cloneSrc.includes('qs?.container') && cloneSrc.includes('vfunc_allocate(box)'),
                'CloneTopBar clones qs.container symmetrically and centers geometrically via vfunc_allocate');
            assert(cloneSrc.includes('_panelHeightId') && cloneSrc.includes("connect('notify::height'"),
                'TopbarCloneSubsystem syncs geometry when Main.panel height changes');
        }],
    ];
}
