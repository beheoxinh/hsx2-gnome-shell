import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

function readText(relPath) {
    const file = Gio.File.new_for_path(GLib.get_current_dir() + '/' + relPath);
    const [ok, bytes] = file.load_contents(null);
    if (!ok)
        throw new Error(`Cannot read ${relPath}`);
    return new TextDecoder().decode(bytes);
}

function sliceMethod(src, startSig, endSig) {
    const start = src.indexOf(startSig);
    if (start === -1)
        throw new Error(`Signature not found: ${startSig}`);
    const end = endSig ? src.indexOf(endSig, start + startSig.length) : src.length;
    if (end === -1)
        throw new Error(`End signature not found: ${endSig}`);
    return src.slice(start, end);
}

export function run({assert}) {
    const appIconsSrc = readText('modules/alienware-dash-to-panel@hsx2coder/appIcons.js');
    const taskbarSrc = readText('modules/alienware-dash-to-panel@hsx2coder/taskbar.js');

    return [
        ['_showDots schedules T3 / _resetDots unconditionally for pinned apps with 0 windows', () => {
            const showDots = sliceMethod(appIconsSrc, '    _showDots() {', '    _resetDots(');
            assert(showDots.includes('this._dotsConfigured = false'),
                '_showDots initializes _dotsConfigured = false');
            assert(showDots.includes('this._dotsInitialized = false'),
                '_showDots initializes _dotsInitialized = false');
            assert(showDots.includes('this._dotsMappedOnce = false'),
                '_showDots initializes _dotsMappedOnce = false');
            assert(showDots.includes('T3,'), '_showDots schedules T3');
            assert(showDots.includes('this._resetDots()'), '_showDots calls _resetDots()');
            assert(!showDots.includes('if (this._nWindows > 0)'),
                '_showDots must not skip _resetDots() when _nWindows === 0');
        }],

        ['_resetDots resets size before measuring get_preferred_, guards stage, and marks _dotsConfigured', () => {
            const resetDots = sliceMethod(appIconsSrc, '    _resetDots(ignoreSizeReset) {', '    _settingsChangeRefresh()');
            const resetIdx = resetDots.indexOf('d.set_size(-1, -1)');
            const stageIdx = resetDots.indexOf('if (this.get_stage())');
            const measureIdx = resetDots.indexOf('get_preferred_${sizeProp}');
            const configIdx = resetDots.indexOf('this._dotsConfigured = true');
            assert(resetIdx !== -1 && stageIdx !== -1 && measureIdx !== -1 && configIdx !== -1,
                '_resetDots has reset, stage guard, measurement, and _dotsConfigured');
            assert(resetIdx < stageIdx && stageIdx < measureIdx && measureIdx < configIdx,
                '_resetDots clears size before guarded measurement and sets _dotsConfigured = true afterwards');
        }],

        ['onWindowsChanged updates indicator and queues repaints when window count changes', () => {
            const onWinChanged = sliceMethod(appIconsSrc, '    onWindowsChanged() {', '    onWindowEnteredOrLeft(');
            assert(onWinChanged.includes('const prevWindows = this._nWindows'),
                'onWindowsChanged snapshots previous _nWindows');
            assert(onWinChanged.includes('if (this._nWindows !== prevWindows)'),
                'onWindowsChanged detects window count changes');
            assert(onWinChanged.includes('this._displayProperIndicator()'),
                'onWindowsChanged calls _displayProperIndicator()');
            assert(onWinChanged.includes('this._focusedDots?.queue_repaint()'),
                'onWindowsChanged queues repaint on _focusedDots');
            assert(onWinChanged.includes('this._unfocusedDots?.queue_repaint()'),
                'onWindowsChanged queues repaint on _unfocusedDots');
        }],

        ['_focusIndicatorKey includes this._nWindows', () => {
            const keyFn = sliceMethod(appIconsSrc, '    _focusIndicatorKey() {', '    _onFocusAppChanged()');
            assert(keyFn.includes('this._nWindows'),
                '_focusIndicatorKey includes _nWindows so focus cache invalidates across window count changes');
        }],

        ['_onSwitchWorkspace and _onOverviewWindowDragEnd sync windows and repaint under isolate-workspaces', () => {
            const dragEnd = sliceMethod(appIconsSrc, '    _onOverviewWindowDragEnd() {', '    _onSwitchWorkspace()');
            assert(dragEnd.includes("iconCfg.bool('isolate-workspaces')"),
                '_onOverviewWindowDragEnd checks isolate-workspaces');
            assert(dragEnd.includes('this._updateWindows()') &&
                dragEnd.includes('this._focusedDots?.queue_repaint()') &&
                dragEnd.includes('this._unfocusedDots?.queue_repaint()'),
                '_onOverviewWindowDragEnd updates windows and queues repaints on change');

            const switchWs = sliceMethod(appIconsSrc, '    _onSwitchWorkspace() {', '    _displayProperIndicator()');
            assert(switchWs.includes("iconCfg.bool('isolate-workspaces')"),
                '_onSwitchWorkspace checks isolate-workspaces');
            assert(switchWs.includes('this._updateWindows()') &&
                switchWs.includes('this._focusedDots?.queue_repaint()') &&
                switchWs.includes('this._unfocusedDots?.queue_repaint()'),
                '_onSwitchWorkspace updates windows and queues repaints on change');
        }],

        ['onWindowEnteredOrLeft accepts monitor index 0 (number >= 0) and repaints on count change', () => {
            const enteredOrLeft = sliceMethod(appIconsSrc, '    onWindowEnteredOrLeft(display, number, metaWindow) {', '    updateTitleStyle()');
            assert(enteredOrLeft.includes('number >= 0'),
                'onWindowEnteredOrLeft handles monitor index 0');
            assert(!enteredOrLeft.includes('number > 0'),
                'onWindowEnteredOrLeft does not skip monitor index 0');
            assert(enteredOrLeft.includes('this._focusedDots?.queue_repaint()') &&
                enteredOrLeft.includes('this._unfocusedDots?.queue_repaint()'),
                'onWindowEnteredOrLeft repaints when _nWindows changes');
        }],

        ['_displayProperIndicator self-heals unconfigured dots before _setIconStyle and gates _dotsInitialized', () => {
            const displayInd = sliceMethod(appIconsSrc, '    _displayProperIndicator() {', '    _animateDotDisplay(');
            const healIdx = displayInd.indexOf('if (this._isGroupApps && (!this._dotsConfigured || this._containerSize <= 0))');
            const resetCallIdx = displayInd.indexOf('this._resetDots(false)');
            const setIconStyleIdx = displayInd.indexOf('this._setIconStyle(isFocused)');
            assert(healIdx !== -1 && resetCallIdx !== -1 && setIconStyleIdx !== -1,
                '_displayProperIndicator has self-heal and _setIconStyle');
            assert(healIdx < resetCallIdx && resetCallIdx < setIconStyleIdx,
                '_displayProperIndicator heals dots before _setIconStyle');
            assert(displayInd.includes('if (this._dotsConfigured && this._containerSize > 0)\n          this._dotsInitialized = true'),
                '_displayProperIndicator only sets _dotsInitialized when dots are configured and measured');
        }],

        ['_animateDotDisplay short-circuits duration <= 0 or zero-delta size changes', () => {
            const animateDots = sliceMethod(appIconsSrc, '    _animateDotDisplay(', '    _isFocusedWindow()');
            assert(animateDots.includes('if (duration <= 0 || dots[sizeProp] === newSize)'),
                '_animateDotDisplay applies properties directly when duration <= 0 or size unchanged');
        }],

        ['taskbar _redisplay reconciles kept grouped icons and _adjustIconSize refreshes dots', () => {
            const redisplay = sliceMethod(taskbarSrc, '  _redisplay() {', '  _getRunningApps()');
            assert(redisplay.includes('existingIcon._nWindows !== expectedAppInfos[i].windows.length') &&
                redisplay.includes('existingIcon.onWindowsChanged()'),
                'taskbar _redisplay reconciles kept/moved grouped icons whose _nWindows is stale');

            const adjustSize = sliceMethod(taskbarSrc, '  _adjustIconSize() {', '  sortAppsCompareFunction(');
            assert(adjustSize.includes('delegate instanceof AppIcons.TaskbarAppIcon') &&
                adjustSize.includes('delegate._resetDots()') &&
                adjustSize.includes('delegate._displayProperIndicator()'),
                'taskbar _adjustIconSize refreshes configured grouped TaskbarAppIcon dots');
        }],
    ];
}
