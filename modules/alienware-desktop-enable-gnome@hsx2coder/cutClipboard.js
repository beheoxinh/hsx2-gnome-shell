// Clipboard formats a file cut can be stored in, in the order the desktop
// helper reads them: the binary one, then the text one older Nautilus used.
export const CUT_MIMETYPES = ['x-special/gnome-copied-files', 'text/plain;charset=utf-8'];

/**
 * Whether clipboard text is still the cut of exactly these files.
 *
 * @param {string|null} text clipboard contents in one of CUT_MIMETYPES
 * @param {string[]} uris the files that were cut, in order
 */
export function isSameCut(text, uris) {
    if (!text || !uris.length)
        return false;
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
    if (lines[0] === 'x-special/nautilus-clipboard')
        lines.shift();
    const files = uris.map(u => u.trim()).filter(Boolean);
    return lines.shift() === 'cut' &&
        lines.length === files.length &&
        lines.every((line, i) => line === files[i]);
}
