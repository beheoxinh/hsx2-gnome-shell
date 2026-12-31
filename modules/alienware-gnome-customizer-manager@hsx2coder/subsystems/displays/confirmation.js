// Shell's handler creates DisplayChangeDialog synchronously before this
// later signal handler runs. Track that exact dialog, never a global rejection
// which could accidentally revert a newer GNOME Settings transaction.
export function watchDisplayConfirmation(wm, modalGroup) {
    const existing = new Set(modalGroup.get_children());
    let count = 0;
    let dialog = null;
    let closed = 0;
    const signal = wm.connect('confirm-display-change', () => {
        count++;
        if (count !== 1)
            return;
        dialog = modalGroup.get_children().find(actor => !existing.has(actor) && actor._wm === wm &&
            typeof actor._onFailure === 'function') ?? null;
        if (dialog)
            closed = dialog.connect('closed', () => { dialog = null; closed = 0; });
    });
    let stopped = false;
    return {
        reject() {
            if (!stopped && count === 1 && dialog)
                dialog._onFailure();
        },
        stop() {
            if (stopped)
                return;
            stopped = true;
            wm.disconnect(signal);
            if (dialog && closed)
                dialog.disconnect(closed);
            dialog = null;
        },
    };
}
