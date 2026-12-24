// Clipboard formats a file cut can be stored in, in the order the desktop
// helper reads them: the binary one, then the text one older Nautilus used.
export const CUT_MIMETYPES = ['x-special/gnome-copied-files', 'text/plain;charset=utf-8'];

/**
 * The files that clipboard text cuts.
 *
 * @param {string|null} text clipboard contents in one of CUT_MIMETYPES
 * @returns {string[]} their URIs, empty when the text is not a cut
 */
export function cutUris(text) {
    const lines = (text ?? '').split('\n').map(l => l.trim()).filter(Boolean);
    if (lines[0] === 'x-special/nautilus-clipboard')
        lines.shift();
    return lines.shift() === 'cut' ? lines : [];
}

/**
 * Whether clipboard text is still the cut of exactly these files.
 *
 * @param {string|null} text clipboard contents in one of CUT_MIMETYPES
 * @param {string[]} uris the files that were cut, in order
 */
export function isSameCut(text, uris) {
    const cut = cutUris(text);
    const files = uris.map(u => u.trim()).filter(Boolean);
    return cut.length > 0 &&
        cut.length === files.length &&
        cut.every((uri, i) => uri === files[i]);
}
