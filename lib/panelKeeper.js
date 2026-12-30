/**
 * The Shell rebuilds its top bar on every session mode change: it appends its
 * own items to the end of their box again and shows all of them. Stock GNOME
 * never notices, because extensions are disabled across a lock. The suite stays
 * loaded when the unlock comes before its deferred teardown (see
 * LockChromeFade.revive): Activities then ended up behind the Command Menu
 * buttons, and items the suite had hidden came back.
 *
 * While installed, an item already on the bar stays where it is, and after an
 * unlock keeps the visibility it had before the lock.
 *
 * No imports, so the unit tests can drive it with a fake panel.
 */

let patch = null;

function hiddenRoles(panel) {
    return new Set(Object.keys(panel.statusArea)
        .filter(role => panel.statusArea[role]?.container?.visible === false));
}

function replace(target, name, fn) {
    const hadOwn = Object.prototype.hasOwnProperty.call(target, name);
    const orig = target[name];
    target[name] = fn;
    return () => {
        // someone wrapped us: the inactive wrapper stays as a pass-through
        if (target[name] !== fn)
            return;
        if (hadOwn)
            target[name] = orig;
        else
            delete target[name];
    };
}

export function installPanelKeeper(panel, sessionMode) {
    if (patch || typeof panel?._updateBox !== 'function' ||
        typeof panel._hideIndicators !== 'function')
        return;

    const state = {active: true, beforeLock: null, keepHidden: new Set()};
    const origHide = panel._hideIndicators;
    const origUpdateBox = panel._updateBox;

    // first call of every rebuild, before the Shell changes any visibility
    const restoreHide = replace(panel, '_hideIndicators', function () {
        if (state.active) {
            if (sessionMode.isLocked) {
                state.beforeLock ??= hiddenRoles(this);
                state.keepHidden = new Set();
            } else {
                state.keepHidden = state.beforeLock ?? hiddenRoles(this);
                state.beforeLock = null;
            }
        }
        return origHide.call(this);
    });

    const restoreUpdateBox = replace(panel, '_updateBox', function (elements, box) {
        if (!state.active)
            return origUpdateBox.call(this, elements, box);
        const missing = [];
        for (const role of elements) {
            const container = this.statusArea[role]?.container;
            if (container?.get_parent())
                container.visible = !state.keepHidden.has(role);
            else
                missing.push(role);
        }
        if (missing.length)
            origUpdateBox.call(this, missing, box);
        return undefined;
    });

    patch = {state, restore: [restoreHide, restoreUpdateBox]};
}

export function uninstallPanelKeeper() {
    if (!patch)
        return;
    patch.state.active = false;
    patch.restore.forEach(restore => restore());
    patch = null;
}
