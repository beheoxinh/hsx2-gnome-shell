import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {Turns} from '../lib/turns.js';
import {hasBacklight} from '../lib/headless.js';

function readText(relPath) {
    const file = Gio.File.new_for_path(GLib.get_current_dir() + '/' + relPath);
    const [ok, bytes] = file.load_contents(null);
    if (!ok)
        throw new Error(`Cannot read ${relPath}`);
    return new TextDecoder().decode(bytes);
}

export function run({assert, assertEqual}) {
    return [
        ['Turns.nextFrame runs FIFO in headless GJS and resolves true', async () => {
            const turns = new Turns();
            const order = [];

            turns.run(() => order.push('run-1'));
            const ok1 = await turns.nextFrame();
            order.push('frame-1');
            const ok2 = await turns.nextFrame();
            order.push('frame-2');

            assertEqual(ok1, true, 'first nextFrame should resolve true');
            assertEqual(ok2, true, 'second nextFrame should resolve true');
            assertEqual(order.join(','), 'run-1,frame-1,frame-2', 'FIFO turn order');
            turns.cancel();
        }],

        ['Turns.cancel cancels pending nextFrame steps and resolves false', async () => {
            const turns = new Turns();
            const p1 = turns.nextFrame();
            const p2 = turns.nextFrame();
            turns.cancel();
            const [r1, r2] = await Promise.all([p1, p2]);
            assertEqual(r1, false, 'cancelled nextFrame 1 resolves false');
            assertEqual(r2, false, 'cancelled nextFrame 2 resolves false');
        }],

        ['hasBacklight caches consistently across repeated calls', () => {
            const first = hasBacklight();
            const second = hasBacklight();
            assertEqual(typeof first, 'boolean', 'hasBacklight returns boolean');
            assertEqual(first, second, 'hasBacklight returns cached value');
        }],

        ['Root extension awaits module promises sequentially with single uiGroup batch', () => {
            const src = readText('extension.js');
            assert(src.includes('beginUiClassBatch'), 'uses refcounted beginUiClassBatch');
            assert(src.includes('endUiClassBatch'), 'uses refcounted endUiClassBatch');
            assert(src.includes('_buildSequential'), 'uses sequential build');
            assert(src.includes('await pending;'), 'awaits async module enable before advancing');
        }],

        ['TopbarClone builds during UnlockFade and deduplicates unchanged rebuilds', () => {
            const src = readText('modules/alienware-topbar@hsx2coder/subsystems/topbar-clone/main.js');
            assert(src.includes('Main.screenShield?.locked && !isUnlocking()'),
                'TopbarClone allows build during UnlockFade');
            assert(src.includes('_builtSignature === this._computeSignature()'),
                'TopbarClone skips rebuild when layout signature is unchanged');
        }],

        ['DING deduplicates unchanged geometry and fades non-adopted desktop windows', () => {
            const dingExt = readText('modules/alienware-desktop-enable-gnome@hsx2coder/extension.js');
            assert(dingExt.includes('sig !== this._lastGeometrySig'),
                'DING deduplicates unchanged desktopGeometry');
            const x11 = readText('modules/alienware-desktop-enable-gnome@hsx2coder/emulateX11WindowType.js');
            assert(x11.includes('this.addWindow(window, true)'),
                'DING marks adopted windows so unlock does not re-fade them');
            assert(x11.includes("opacity: 255") && x11.includes('duration: 320'),
                'DING fades newly mapped desktop icon windows');
        }],

        ['Root extension parks stylesheets on lock and restores on theme reload', () => {
            const src = readText('extension.js');
            assert(src.includes('_parkedStylesheets'), 'parks stylesheets across lock');
            assert(src.includes('_onThemeContextChanged'), 're-attaches stylesheets after Main.loadTheme()');
        }],

        ['modules.js caches metadata.json across buildSubMetadata calls', () => {
            const src = readText('modules.js');
            assert(src.includes('_metaCache'), 'caches parsed metadata.json');
        }],

        ['Media IconResolver keeps app list across lock and Tonearm skips unmapped timer', () => {
            const resolver = readText('modules/alienware-dash-to-panel@hsx2coder/media/utils/icon/IconResolver.js');
            const fnBody = resolver.slice(resolver.indexOf('export function clearIconCache()'));
            assert(!fnBody.includes('_invalidateAppList'),
                'clearIconCache preserves _allApps across lock/unlock');
            const tonearm = readText('modules/alienware-dash-to-panel@hsx2coder/media/utils/ui/widgets/tonearm.js');
            assert(tonearm.includes('!this.is_mapped()'),
                'Tonearm skips 60fps repaint timer when unmapped');
        }],

        ['LockScreen defers sweep.width and FullscreenAdapter delegates to MessageTrayManager', () => {
            const lockSub = readText('modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/lock-screen/subsystem.js');
            assert(lockSub.includes('Meta.LaterType.BEFORE_REDRAW'),
                'LockScreen defers sweep.width mutation out of allocation');
            const fs = readText('modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/notification-configurator/managers/message-tray/fullscreen.js');
            assert(/if\s*\(!settingsManager\.fullscreenEnabled\)\s*\{\s*return;\s*\}/.test(fs),
                'FullscreenAdapter returns without calling original() early so IdleAdapter runs');
        }],

        ['Round 3: teardown batches uiGroup, PanelApi refcounts, Clipboard & DING avoid sync stalls', () => {
            const rootSrc = readText('extension.js');
            const teardownStart = rootSrc.indexOf('    _teardown() {');
            const teardownBlock = rootSrc.slice(teardownStart, rootSrc.indexOf('_ensureStylesheetsLoaded()', teardownStart));
            assert(teardownBlock.includes('withBatchedUiClasses('),
                '_teardown() must wrap module disable in withBatchedUiClasses');

            const panelApi = readText('modules/alienware-topbar@hsx2coder/subsystems/panel/api.js');
            assert(panelApi.includes('_jpClassRefs'),
                'Topbar PanelApi must refcount shared _jpClassRefs');
            assert(panelApi.includes('beginBatch()'),
                'Topbar PanelApi must batch refresh-styles');

            const clipExt = readText('modules/alienware-topbar@hsx2coder/subsystems/widgets/clipboard/extension.js');
            assert(!clipExt.includes('clipItemsArr[lastIdx]'),
                '_ensureHistoryBuilt must not reference out-of-scope clipItemsArr');
            assert(clipExt.includes('this.clipItemsRadioGroup[lastIdx]') && clipExt.includes('_clearedOnBoot'),
                'Clipboard must use this.clipItemsRadioGroup and guard _clearedOnBoot');

            const dingDbus = readText('modules/alienware-desktop-enable-gnome@hsx2coder/app/dbusUtils.js');
            const dingInit = dingDbus.slice(dingDbus.indexOf('function init()'));
            assert(!dingInit.includes("getIntrospectionData(\n        'org.gnome.Nautilus'") &&
                !dingInit.includes("getIntrospectionData('org.gnome.Nautilus'"),
                'DING dbusUtils init() must not synchronously introspect Nautilus');

            const dingExt = readText('modules/alienware-desktop-enable-gnome@hsx2coder/extension.js');
            const launchStart = dingExt.indexOf('    launchDesktop() {');
            const launchBlock = dingExt.slice(launchStart, dingExt.indexOf('_watchDesktopProcess(', launchStart));
            assert(launchBlock.includes("'-D'"),
                'DING launchDesktop() must pass -D monitor geometry');
        }],

        ['Round 4: startup deadlock guard, lightbox.active, lazy menu.open, & actor cleanup', () => {
            const rootSrc = readText('extension.js');
            assert(rootSrc.includes('hideOverviewOnComplete'),
                'Cold login must defer Main.overview.hide() to startup-complete when already visible');

            const shieldSrc = readText('lib/shieldFx.js');
            assert(shieldSrc.includes('_shortLightbox?.active') && !shieldSrc.includes('_shortLightbox?.shown'),
                'shieldFx must check Lightbox.active instead of nonexistent .shown');

            const smSrc = readText('modules/alienware-topbar@hsx2coder/subsystems/system-monitor/extension.js');
            assert(smSrc.includes('import Shell from "gi://Shell";'),
                'system-monitor must import Shell');
            assert(smSrc.includes('tray.menu.open = animate =>'),
                'system-monitor must build lazy menu before PopupMenu.open isEmpty() check');

            const cmdSrc = readText('modules/alienware-topbar@hsx2coder/subsystems/widgets/command-menu/extension.js');
            assert(cmdSrc.includes('this.menu.open = animate =>'),
                'command-menu must populate lazy menu before PopupMenu.open isEmpty() check');

            const cloneSrc = readText('modules/alienware-topbar@hsx2coder/subsystems/topbar-clone/main.js');
            assert(cloneSrc.includes('box.panelBox._isClonePanelBox = true'),
                'TopbarClone must tag box.panelBox._isClonePanelBox');

            const dashApi = readText('modules/alienware-dash-to-panel@hsx2coder/lib/api.js');
            assert(dashApi.includes('_jpClassRefs'),
                'DashApi must refcount _jpClassRefs');

            const pmSrc = readText('modules/alienware-dash-to-panel@hsx2coder/panelManager.js');
            assert(pmSrc.includes('p.clipContainer.destroy()'),
                'PanelManager.disable() must destroy p.clipContainer');
        }],

        ['Cold-login zero-jank: staged CSS, invisible birth, lazy standalone menus, & warmup fade-in', () => {
            const shieldSrc = readText('lib/shieldFx.js');
            assert(shieldSrc.includes('export const WARMUP_OPACITY'),
                'shieldFx must export WARMUP_OPACITY');
            assert(shieldSrc.includes('export function afterNextFrame'),
                'shieldFx must export afterNextFrame');
            assert(shieldSrc.includes('export function whenSettled'),
                'shieldFx must export whenSettled');
            assert(shieldSrc.includes('export function setLoginBuilding') &&
                shieldSrc.includes('export function isLoginBuilding'),
                'shieldFx must export setLoginBuilding and isLoginBuilding');

            const rootSrc = readText('extension.js');
            assert(rootSrc.includes('!coldLogin') && rootSrc.includes('_ensureStylesheetsLoadedStaged'),
                'extension.js must defer CSS loading on cold login and stage it per frame');
            assert(rootSrc.includes('_installLoginHideWatcher') && rootSrc.includes('_removeLoginHideWatcher'),
                'extension.js must guard uiGroup child-added while login build is active');
            assert(rootSrc.includes('prefetch_sensors'),
                'extension.js must pre-warm hwmon sensors during startup');
            assert(rootSrc.includes('LOGIN_REVEAL_DEADLINE') &&
                rootSrc.includes('whenSettled(') &&
                rootSrc.includes('WARMUP_OPACITY') &&
                rootSrc.includes('afterNextFrame('),
                'extension.js must reveal login panels via whenSettled + WARMUP_OPACITY + afterNextFrame with deadline');

            const dtpPanelSrc = readText('modules/alienware-dash-to-panel@hsx2coder/panel.js');
            assert(dtpPanelSrc.includes('isElemVisible(Pos.SYSTEM_MENU)') &&
                dtpPanelSrc.includes('_ensureStandaloneElement(element)'),
                'DTP Panel must lazily construct standalone elements only when visible and recreate on demand');
            assert(dtpPanelSrc.includes('!this.panelManager?._stagedResets'),
                'DTP Panel.updateElementPositions must not toggle hide/show during staged resets');

            const dtpPmSrc = readText('modules/alienware-dash-to-panel@hsx2coder/panelManager.js');
            assert(dtpPmSrc.includes('if (isLoginBuilding()) panelBox.opacity = 0'),
                'PanelManager._createPanel must birth panelBox invisible during login build');

            const dtpStyleSrc = readText('modules/alienware-dash-to-panel@hsx2coder/panelStyle.js');
            assert(dtpStyleSrc.includes('sysContainer ? [sysContainer] : []') &&
                dtpStyleSrc.includes('dmContainer ? [dmContainer] : []'),
                'PanelStyle must null-guard lazy standalone systemMenu and dateMenu containers');

            const cloneSrc = readText('modules/alienware-topbar@hsx2coder/subsystems/topbar-clone/main.js');
            assert(cloneSrc.includes('opacity: isLoginBuilding() ? 0 : 255'),
                'ClonePanelBox must birth invisible during login build');

            const topbarExtSrc = readText('modules/alienware-topbar@hsx2coder/extension.js');
            assert(topbarExtSrc.includes('isSuiteBuilding()') && topbarExtSrc.includes('!isLoginBuilding()'),
                'TopbarExtension must stage widgets during suite build and avoid double-fade on login');

            const gcmSrc = readText('modules/alienware-gnome-customizer-manager@hsx2coder/extension.js');
            assert(gcmSrc.includes('isSuiteBuilding()') && gcmSrc.includes('turns.nextFrame()'),
                'GnomeCustomizerManagerExtension must stage subsystems across frame turns during suite build');

            const dingX11Src = readText('modules/alienware-desktop-enable-gnome@hsx2coder/emulateX11WindowType.js');
            assert(dingX11Src.includes('whenSettled(') &&
                dingX11Src.includes('WARMUP_OPACITY') &&
                dingX11Src.includes('afterNextFrame(') &&
                dingX11Src.includes('this._cancelFade'),
                'DING EmulateX11WindowType must fade in via whenSettled + WARMUP_OPACITY + afterNextFrame and cancel in disconnect()');
        }],
    ];
}
