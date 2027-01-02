// Shell shutdown detection shared by every module.
//
// The shell never calls disable() when it exits. It tears its actors down
// (Main.panel, panelBox, the taskbar scroll view...) and only then emits
// monitors-changed / workareas-changed one last time, so handlers that are
// still connected read already-disposed objects and fill the journal with
// "has been already disposed" criticals on every logout or reboot.
//
// MetaDisplay emits 'closing' at the start of meta_display_close(), but on
// GNOME 50 that comes too late: the stage's actors are destroyed first, then
// main.js blocks in a nested main loop inside its global 'shutdown' handler,
// and idles queued by the teardown (workareas-changed and friends) run in
// that loop, before 'closing' and before any 'shutdown' handler an extension
// connects. The first thing the teardown does that an extension can see is
// destroying Main.layoutManager.uiGroup, which otherwise lives for the whole
// session. Both signals latch the flag; handlers that can run during that
// window check isShellClosing() and return early.
//
// The handlers are connected once per shell process, on first import, and
// deliberately never disconnected: ESM modules stay loaded across
// disable()/enable(), the flag only ever goes from false to true, and the
// display and the UI group outlive every extension.

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

let closing = false;

try {
    global.display.connect('closing', () => {
        closing = true;
    });
    Main.layoutManager.uiGroup.connect('destroy', () => {
        closing = true;
        // A notification that arrives from here on (an extension reporting
        // that it was stopped) would be put in the disposed banner bin. That
        // revived actor is freed by the last garbage collection and crashes
        // the shell in it: no banner any more, whatever part of the suite runs.
        Main.messageTray._showNotification = () => {};
    });
} catch (e) {
    // the shell UI is not set up (never the case once extensions load)
}

/** True once the shell has started shutting down. */
export function isShellClosing() {
    return closing;
}
