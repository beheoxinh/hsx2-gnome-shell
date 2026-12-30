// Keyboard Shortcut: what a Super press does while "Super opens the app grid"
// is on (spec §5.3). Pure. GNOME's own handler (ui/overviewControls.js:420 in
// GNOME 50) ignores Super while sticky keys are on; this one does the same.

/**
 * @param {{visible: boolean, closing?: boolean, hide(): void, showApps(): void}} overview
 * @param {boolean} stickyKeys
 * @returns {'ignored'|'hide'|'apps'}
 */
export function superAppGridPress(overview, stickyKeys) {
    if (stickyKeys)
        return 'ignored';
    if (overview.visible && !overview.closing) {
        overview.hide();
        return 'hide';
    }
    overview.showApps();
    return 'apps';
}
