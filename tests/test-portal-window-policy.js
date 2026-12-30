import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    PORTAL_PICKER_ID,
    PORTAL_PICKER_DESKTOP,
    isPortalPickerWindow,
    isPortalPickerApp,
    isOrphanPortalPicker,
    effectiveParentWindow,
    isEligibleLogicalParent,
    computeCenteredPosition,
    resolveOrphanFocusAction,
    parseCallerState,
} from '../lib/filePicker/windowPolicy.js';
import {terminalArgv} from '../lib/filePicker/logic.js';
import {CaptionFormatter} from '../lib/filePicker/metadata.js';
import {lookupCachedThumbnail} from '../lib/filePicker/thumbnails.js';

function makeWin(opts = {}) {
    return {
        get_wm_class: () => opts.wmClass ?? null,
        get_wm_class_instance: () => opts.wmInstance ?? null,
        get_gtk_application_id: () => opts.gtkAppId ?? null,
        get_transient_for: () => opts.transientFor ?? null,
        is_override_redirect: () => !!opts.overrideRedirect,
        window_type: opts.windowType ?? 0, // Meta.WindowType.NORMAL
        skip_taskbar: !!opts.skipTaskbar,
        minimized: !!opts.minimized,
        customJS_ding: !!opts.ding,
        _hsx2LogicalParent: opts.logicalParent ?? null,
    };
}

export function run({ assert, assertEqual }) {
    return [
        ['identifies portal picker by wm_class, instance, or gtk_application_id', () => {
            assert(isPortalPickerWindow(makeWin({ wmClass: PORTAL_PICKER_ID })));
            assert(isPortalPickerWindow(makeWin({ wmInstance: PORTAL_PICKER_ID })));
            assert(isPortalPickerWindow(makeWin({ gtkAppId: PORTAL_PICKER_ID })));
            assert(!isPortalPickerWindow(makeWin({ wmClass: 'org.gnome.Nautilus' })));
            assert(!isPortalPickerWindow(null));
        }],

        ['identifies portal picker Shell.App by desktop id', () => {
            assert(isPortalPickerApp({ get_id: () => PORTAL_PICKER_DESKTOP }));
            assert(!isPortalPickerApp({ get_id: () => 'org.gnome.Nautilus.desktop' }));
            assert(!isPortalPickerApp(null));
        }],

        ['distinguishes orphan picker (parent=none) from attached picker (parent=wayland)', () => {
            const caller = makeWin({ wmClass: 'antigravity' });
            const orphan = makeWin({ gtkAppId: PORTAL_PICKER_ID });
            const attached = makeWin({ gtkAppId: PORTAL_PICKER_ID, transientFor: caller });
            assert(isOrphanPortalPicker(orphan));
            assert(!isOrphanPortalPicker(attached));
            assert(!isOrphanPortalPicker(caller));
        }],

        ['effectiveParentWindow resolves transient_for, logical parent, and guards cycles', () => {
            const appWin = makeWin({ wmClass: 'antigravity' });
            const attached = makeWin({ gtkAppId: PORTAL_PICKER_ID, transientFor: appWin });
            const orphan = makeWin({ gtkAppId: PORTAL_PICKER_ID, logicalParent: appWin });
            const nested = makeWin({ gtkAppId: PORTAL_PICKER_ID, transientFor: orphan });
            assertEqual(effectiveParentWindow(attached), appWin);
            assertEqual(effectiveParentWindow(orphan), appWin);
            assertEqual(effectiveParentWindow(nested), appWin);

            const cyclicA = makeWin({ gtkAppId: PORTAL_PICKER_ID });
            const cyclicB = makeWin({ gtkAppId: PORTAL_PICKER_ID, logicalParent: cyclicA });
            cyclicA._hsx2LogicalParent = cyclicB;
            assertEqual(effectiveParentWindow(cyclicA), null);
        }],

        ['isEligibleLogicalParent accepts normal user windows and rejects non-parent surfaces', () => {
            assert(isEligibleLogicalParent(makeWin({ wmClass: 'antigravity' })));
            const parent = makeWin({ wmClass: 'antigravity' });
            assert(isEligibleLogicalParent(makeWin({ wmClass: 'antigravity', skipTaskbar: true, transientFor: parent })));

            assert(!isEligibleLogicalParent(null));
            assert(!isEligibleLogicalParent(makeWin({ gtkAppId: PORTAL_PICKER_ID })));
            assert(!isEligibleLogicalParent(makeWin({ ding: true })));
            assert(!isEligibleLogicalParent(makeWin({ minimized: true })));
            assert(!isEligibleLogicalParent(makeWin({ overrideRedirect: true })));
            assert(!isEligibleLogicalParent(makeWin({ windowType: 1 }))); // DESKTOP
            assert(!isEligibleLogicalParent(makeWin({ windowType: 2 }))); // DOCK
            assert(!isEligibleLogicalParent(makeWin({ skipTaskbar: true })));
        }],

        ['computeCenteredPosition centers over caller and clamps to work area', () => {
            const workArea = { x: 0, y: 32, width: 1920, height: 1000 };
            const dialog = { width: 900, height: 600 };

            // Centered over a window in the middle of the monitor
            const caller = { x: 200, y: 100, width: 1200, height: 800 };
            const pos = computeCenteredPosition(dialog, caller, workArea);
            assertEqual(pos.x, 350);
            assertEqual(pos.y, 200);

            // Caller pushed near top-left edge: clamped inside workArea (respecting topbar y=32)
            const topLeftCaller = { x: -100, y: 0, width: 400, height: 300 };
            const clampedTL = computeCenteredPosition(dialog, topLeftCaller, workArea);
            assertEqual(clampedTL.x, 0);
            assertEqual(clampedTL.y, 32);

            // Caller pushed near bottom-right edge: clamped so action bar stays above panel
            const bottomRightCaller = { x: 1600, y: 800, width: 400, height: 300 };
            const clampedBR = computeCenteredPosition(dialog, bottomRightCaller, workArea);
            assertEqual(clampedBR.x, 1020);
            assertEqual(clampedBR.y, 432);

            // No caller: centered inside workArea
            const noCaller = computeCenteredPosition(dialog, null, workArea);
            assertEqual(noCaller.x, 510);
            assertEqual(noCaller.y, 232);

            // Oversized dialog: anchored to workArea top-left so title bar remains reachable
            const huge = computeCenteredPosition({ width: 2200, height: 1200 }, caller, workArea);
            assertEqual(huge.x, 0);
            assertEqual(huge.y, 32);
        }],

        ['resolveOrphanFocusAction keeps picker attached to caller without blocking other apps', () => {
            const parent = makeWin({ wmClass: 'antigravity' });
            const other = makeWin({ wmClass: 'google-chrome' });
            const picker = makeWin({ gtkAppId: PORTAL_PICKER_ID, logicalParent: parent });

            // Focus on picker itself
            let act = resolveOrphanFocusAction({ picker, parent }, parent, picker);
            assertEqual(act.above, true);
            assertEqual(act.activate, false);

            // User clicks parent directly while picker was focused (e.g. copy a path): stay above, don't steal focus
            act = resolveOrphanFocusAction({ picker, parent }, picker, parent);
            assertEqual(act.above, true);
            assertEqual(act.activate, false);

            // User switches to Chrome: drop always-on-top so picker doesn't cover Chrome
            act = resolveOrphanFocusAction({ picker, parent }, picker, other);
            assertEqual(act.above, false);
            assertEqual(act.activate, false);

            // User returns from Chrome to Antigravity: raise picker AND re-activate it like a real modal dialog
            act = resolveOrphanFocusAction({ picker, parent }, other, parent);
            assertEqual(act.above, true);
            assertEqual(act.activate, true);

            // No parent (empty workspace): stay above so picker can never be lost
            act = resolveOrphanFocusAction({ picker, parent: null }, picker, other);
            assertEqual(act.above, true);
            assertEqual(act.activate, false);
        }],

        ['parseCallerState validates fresh caller hints and rejects stale or self entries', () => {
            const now = 1_700_000_000_000;
            const ok = parseCallerState(
                JSON.stringify({ desktopId: 'antigravity.desktop', name: 'Antigravity', ts: now - 5000, bootId: 'boot-a' }),
                now,
                undefined,
                'boot-a',
            );
            assertEqual(ok?.desktopId, 'antigravity.desktop');
            assertEqual(ok?.name, 'Antigravity');

            // Still valid during a long single-app session (e.g. 2 hours) on the same boot
            const longSession = parseCallerState(
                JSON.stringify({ desktopId: 'antigravity.desktop', name: 'Antigravity', ts: now - 2 * 3600_000, bootId: 'boot-a' }),
                now,
                undefined,
                'boot-a',
            );
            assertEqual(longSession?.name, 'Antigravity');

            // Rejected when bootId differs (leftover file from an earlier boot)
            assertEqual(
                parseCallerState(
                    JSON.stringify({ desktopId: 'antigravity.desktop', name: 'Antigravity', ts: now - 5000, bootId: 'boot-old' }),
                    now,
                    undefined,
                    'boot-new',
                ),
                null,
            );

            // Stale hint (> 24h)
            assertEqual(
                parseCallerState(JSON.stringify({ desktopId: 'antigravity.desktop', name: 'Antigravity', ts: now - 25 * 3600_000 }), now),
                null,
            );
            // Portal self entry must never be shown
            assertEqual(
                parseCallerState(JSON.stringify({ desktopId: PORTAL_PICKER_DESKTOP, name: 'File Picker', ts: now }), now),
                null,
            );
            // Malformed / empty
            assertEqual(parseCallerState('not json', now), null);
            assertEqual(parseCallerState('', now), null);
        }],

        ['terminalArgv supports cross-distro terminal emulators', () => {
            assertEqual(terminalArgv('/usr/bin/ghostty', '/tmp/a').join('|'), '/usr/bin/ghostty|--working-directory=/tmp/a');
            assertEqual(terminalArgv('/usr/bin/foot', '/tmp/a').join('|'), '/usr/bin/foot|--working-directory=/tmp/a');
            assertEqual(terminalArgv('/usr/bin/blackbox-terminal', '/tmp/a').join('|'), '/usr/bin/blackbox-terminal|-w|/tmp/a');
            assertEqual(terminalArgv('/usr/bin/x-terminal-emulator', '/tmp/a').join('|'), '/usr/bin/x-terminal-emulator');
        }],

        ['CaptionFormatter handles minimal GFileInfo without optional attributes', () => {
            const fmt = new CaptionFormatter({ timeLocale: 'en-US', numberLocale: 'en-US' });
            const bare = new Gio.FileInfo();
            bare.set_file_type(Gio.FileType.REGULAR);
            assertEqual(fmt.get('type', bare), '');
            assertEqual(fmt.get('detailed_type', bare), '');
            assertEqual(fmt.get('mime_type', bare), '');
            assertEqual(fmt.get('owner', bare), '');
            assertEqual(fmt.get('group', bare), '');
            assertEqual(fmt.get('permissions', bare), '');
            assertEqual(fmt.get('size', bare), '');
        }],

        ['lookupCachedThumbnail finds XDG cached thumbnails without GnomeDesktop typelib', () => {
            const cacheDir = GLib.dir_make_tmp('hsx2-thumb-test-XXXXXX');
            const uri = 'file:///tmp/example-photo.png';
            const hash = GLib.compute_checksum_for_string(GLib.ChecksumType.MD5, uri, -1);
            const dir = GLib.build_filenamev([cacheDir, 'thumbnails', 'large']);
            GLib.mkdir_with_parents(dir, 0o700);
            const png = GLib.build_filenamev([dir, `${hash}.png`]);
            GLib.file_set_contents(png, 'fake-png');
            assertEqual(lookupCachedThumbnail(uri, cacheDir), png);
            assertEqual(lookupCachedThumbnail('file:///tmp/missing.png', cacheDir), null);
            GLib.unlink(png);
            GLib.rmdir(dir);
            GLib.rmdir(GLib.build_filenamev([cacheDir, 'thumbnails']));
            GLib.rmdir(cacheDir);
        }],
    ];
}
