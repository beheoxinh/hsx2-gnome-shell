// Shell shutdown detection shared by every module.
//
// The shell never calls disable() when it exits. It tears its actors down
// (Main.panel, panelBox, the taskbar scroll view...) and only then emits
// monitors-changed / workareas-changed one last time, so handlers that are
// still connected read already-disposed objects and fill the journal with
// "has been already disposed" criticals on every logout or reboot.
//
// MetaDisplay emits 'closing' at the start of meta_display_close(), before
// the compositor and the stage go away. Handlers that can run during that
// window check isShellClosing() and return early.
//
// The handler is connected once per shell process, on first import, and
// deliberately never disconnected: ESM modules stay loaded across
// disable()/enable(), the flag only ever goes from false to true, and the
// display outlives every extension.

let closing = false;

try {
    global.display.connect('closing', () => {
        closing = true;
    });
} catch (e) {
    // not running inside the shell (unit tests import modules standalone)
}

/** True once the shell has started shutting down. */
export function isShellClosing() {
    return closing;
}
