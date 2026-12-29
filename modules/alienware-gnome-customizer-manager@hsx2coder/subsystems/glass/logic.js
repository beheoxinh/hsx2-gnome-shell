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
];

// a slider's mute button and a card's close button are flat: they have no plate
const BARE = ['flat', 'message-close-button', 'message-expand-button'];

/** Call `visit` with every tile and card under `root`. */
export function eachChipTarget(root, visit) {
    for (const child of root.get_children()) {
        if (CHIP_TARGETS.some(c => child.has_style_class_name?.(c)) &&
            !BARE.some(c => child.has_style_class_name(c)))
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
    return [before, `background-color: rgba(${red}, ${green}, ${blue}, ${percent / 100}) !important;`]
        .filter(Boolean).join('; ');
}

/** The menus that get glass, from the status areas of every panel. */
export function popupMenus(areas, names) {
    return new Set(areas
        .flatMap(area => names.map(name => area?.[name]?.menu))
        .filter(menu => menu?.box && menu._boxPointer));
}
