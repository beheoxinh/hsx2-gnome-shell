/**
 * gjs keeps the callback it hands to a C function in one place per function,
 * not per call (GNOME/gjs#756, still open with gjs 1.88). When the function is
 * called again from inside its own callback, the inner callback is released
 * twice ("g_closure_unref: assertion 'old_flags.flags.ref_count > 0' failed")
 * and the outer one never. The Shell does that for every dialog attached to a
 * window each time the overview opens (windowPreview.js, workspaceThumbnail.js);
 * the suite's settings are such windows.
 *
 * The replacement collects the windows first and calls back once the C function
 * has returned. Drop it when gjs is fixed.
 *
 * No imports, so the unit tests can drive it with a fake prototype.
 *
 * @param {object} proto Meta.Window.prototype
 * @returns {() => void} puts the original back
 */
export function unnestForeachTransient(proto) {
    const original = proto.foreach_transient;
    const replacement = function (func) {
        const windows = [];
        original.call(this, window => {
            windows.push(window);
            return true;
        });
        try {
            // as in Mutter: the first false ends the walk
            windows.every(window => func(window));
        } catch (e) {
            // gjs logs what a callback throws and ends the walk
            logError(e, '[alienware-suite] foreach_transient');
        }
    };
    proto.foreach_transient = replacement;
    return () => {
        // below someone's later wrapper it stays; it needs nothing of the suite
        if (proto.foreach_transient === replacement)
            proto.foreach_transient = original;
    };
}
