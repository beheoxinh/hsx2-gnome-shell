/**
 * Widgets of the suite that pop up where the glass does not look by itself: the
 * labels and icons of the tray and dock fans, built when a fan opens. Whoever
 * builds one offers it, and GNOME Customizer's glass takes it, now or once it is
 * switched on.
 */
const offered = new Set();
const listeners = new Set();

/** `widget` paints a background that should be glass. */
export function offerGlass(widget) {
    offered.add(widget);
    widget.connect('destroy', () => offered.delete(widget));
    listeners.forEach(listener => listener());
}

export const offeredGlass = () => [...offered];

/** @returns {Function} stops listening */
export function onGlassOffered(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}
