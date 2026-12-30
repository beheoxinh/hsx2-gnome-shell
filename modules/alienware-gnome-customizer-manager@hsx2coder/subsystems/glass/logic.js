/** The parts of the glass popups that need no shell (tests/test-glass.js). */

// Put on the tiles and cards inside a glass popup, rules in the module's
// stylesheet.css. An extension stylesheet beats the shell theme whatever the
// selectors, so a checked toggle must not carry it: it keeps the theme's colour.
export const CHIP = 'hsx2-glass-chip';

export const CHIP_TARGETS = [
    'quick-toggle',
    'quick-toggle-has-menu',
    'quick-toggle-menu-button',
    'icon-button',
    'message',
    'message-list-clear-button',
    'world-clocks-button',
    'weather-button',
    'events-button',
    // a submenu unfolded inside a glass menu
    'popup-sub-menu',
];

// a slider's mute button and a card's close button are flat: they have no plate
const BARE = ['flat', 'message-close-button', 'message-expand-button'];

/** Call `visit` with every tile and card under `root`. */
export function eachChipTarget(root, visit) {
    for (const child of root.get_children()) {
        // one property read: has_style_class_name() for each class costs several
        // times as much, and this runs on every new layout of an open menu
        const names = child.style_class?.split(' ');
        if (names?.some(c => CHIP_TARGETS.includes(c)) && !names.some(c => BARE.includes(c)))
            visit(child);
        eachChipTarget(child, visit);
    }
}

// GNOME's stack of cards relies on an opaque top card: under a see-through one
// the words of the cards below would read through, so they are hidden
const BURIED = ['second-in-stack', 'lower-in-stack'];

/** Give a tile or card the marker, or take it from a checked one. */
export function syncChip(actor) {
    if (actor.has_style_pseudo_class('checked'))
        actor.remove_style_class_name(CHIP);
    else
        actor.add_style_class_name(CHIP);
    if (actor.has_style_class_name('message') && actor.child)
        actor.child.opacity = BURIED.some(c => actor.has_style_pseudo_class(c)) ? 0 : 255;
}

/** Back to how GNOME had it. */
export function dropChip(actor) {
    actor.remove_style_class_name(CHIP);
    if (actor.has_style_class_name('message') && actor.child)
        actor.child.opacity = 255;
}

/** The theme's own popup colour at `percent` opacity, after any inline style. */
export function tintedStyle(before, {red, green, blue}, percent) {
    // "…;; background-color" is a parse error that drops the whole inline style
    return [before?.replace(/[\s;]+$/, ''), `background-color: rgba(${red}, ${green}, ${blue}, ${percent / 100}) !important;`]
        .filter(Boolean).join('; ');
}

// the pop-ups that are not menus, by the class of the widget painting them
const SURFACES = [
    'osd-window', 'workspace-switcher', 'switcher-list', 'modal-dialog', 'notification-banner',
    'candidate-popup-content', 'screenshot-ui-panel', 'resize-popup', 'dash-label',
    'app-folder-dialog',
];
// how deep inside its popup such a widget sits, at most (system dialogs: 4)
const DEPTH = 5;

function painted(actor, depth) {
    if (SURFACES.some(c => actor.has_style_class_name?.(c)))
        return [actor];
    return depth ? (actor.get_children?.() ?? []).flatMap(c => painted(c, depth - 1)) : [];
}

/**
 * What to make glass of, for anything popping up above the desktop: a child of
 * one of the groups pop-ups are added to. Every popup menu is found this way,
 * whoever made it.
 *
 * @returns {{box: object, menu: (object|undefined), later: (boolean|undefined)}[]}
 *   the widgets painting the background; `later` when it gets its colour only on
 *   opening
 */
export function surfacesOf(actor) {
    const menu = actor._delegate;
    if (menu?.box && menu._boxPointer && menu.actor === actor)
        return [{box: menu.box, menu}];
    // the dock's window previews take the panel's colour on every opening
    if (actor.menu?.name === 'preview-menu')
        return [{box: actor.menu, later: true}];
    if (actor.name === 'sm-tooltip-actor')
        return actor.first_child ? [{box: actor.first_child}] : [];
    return painted(actor, DEPTH).map(box => ({box}));
}
