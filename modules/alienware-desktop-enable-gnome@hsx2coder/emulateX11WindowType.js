/* Emulate X11WindowType
 *
 * Copyright (C) 2020 Sergio Costas (rastersoft@gmail.com)
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, version 3 of the License.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 */
/* exported EmulateX11WindowType */
'use strict';
import Clutter from 'gi://Clutter'
import GLib from 'gi://GLib'
import Meta from 'gi://Meta'
import St from 'gi://St'
import * as Main from 'resource:///org/gnome/shell/ui/main.js'
import {WARMUP_OPACITY, afterNextFrame, whenSettled} from '../../lib/shieldFx.js'
import {keepVideosUnder} from '../../lib/liveWallpaper/hub.js'


class ManageWindow {
    /* This class is added to each managed window, and it's used to
       make it behave like an X11 Desktop window.

       Trusted windows will set in the title the characters @!, followed
       by the coordinates where to put the window separated by a colon, and
       ended in semicolon. After that, it can have one or more of these letters

       * B : put this window at the bottom of the screen
       * T : put this window at the top of the screen
       * D : show this window in all desktops
       * H : hide this window from window list

       Using the title is generally not a problem because the desktop windows
       doesn't have a tittle. But some other windows may have and still need to
       take advantage of this, so adding a single blank space at the end of the
       title is equivalent to @!H, and having two blank spaces at the end of the
       title is equivalent to @!HTD. This allows to take advantage of these flags
       even to decorated windows.
    */

    constructor(window, waylandClient, X11Emulator, changedStatusCB, adopted = false) {
        this._waylandClient = waylandClient;
        this._X11Emulator = X11Emulator;
        this._window = window;
        this._signalIDs = [];
        this._changedStatusCB = changedStatusCB;
        this._fadedIn = adopted;
        this._isDesktopIconsWindow = false;
        this._cancelFade = null;
        this._signalIDs.push(window.connect_after('raised', () => {
            if (this._keepAtBottom && !this._keepAtTop) {
                this._window.lower();
                keepVideosUnder();
            }
        }));
        this._signalIDs.push(window.connect('position-changed', () => {
            if (this._fixed && (this._x !== null) && (this._y !== null)) {
                const rect = this._window.get_frame_rect();
                if (rect.x !== this._x || rect.y !== this._y) {
                    this._window.move_frame(true, this._x, this._y);
                }
            }
        }));
        this._signalIDs.push(window.connect('notify::title', () => {
            this._parseTitle();
        }));
        this._signalIDs.push(window.connect('notify::above', () => {
            if (this._keepAtBottom && this._window.above) {
                this._window.unmake_above();
            }
        }));
        this._signalIDs.push(window.connect('notify::minimized', () => {
            this._window.unminimize();
        }));
        this._signalIDs.push(window.connect('notify::maximized-vertically', () => {
            if (window.is_maximized) {
                // Gnome Shell >= 49 API
                if (!window.is_maximized()) {
                    window.maximize();
                }
            } else {
                // Gnome Shell < 49 API
                if (!window.maximized_vertically) {
                    window.maximize(Meta.MaximizeFlags.VERTICAL);
                }
            }
            this._moveIntoPlace();
        }));
        this._signalIDs.push(window.connect('notify::maximized-horizontally', () => {
            if (window.is_maximized) {
                // Gnome Shell >= 49 API
                if (!window.is_maximized()) {
                    window.maximize();
                }
            } else {
                // Gnome Shell < 49 API
                if (!window.maximized_horizontally) {
                    window.maximize(Meta.MaximizeFlags.HORIZONTAL);
                }
            }
            this._moveIntoPlace();
        }));
        this._parseTitle();
    }

    _moveIntoPlace() {
        if (this._moveIntoPlaceID) {
            GLib.source_remove(this._moveIntoPlaceID);
        }
        this._moveIntoPlaceID = GLib.timeout_add(GLib.PRIORITY_LOW, 250, () => {
            // Margins may have changed since the title was parsed (panel
            // resized, work area updated): recompute from the latest data.
            if (this._desktopIndex !== undefined && this._desktopIndex !== null) {
                const d = this._X11Emulator.getMonitorData(this._desktopIndex);
                if (d) {
                    this._x = d.x + (d.marginLeft || 0);
                    this._y = d.y + (d.marginTop || 0);
                }
            }
            if (this._fixed && (this._x !== null) && (this._y !== null)) {
                this._window.move_frame(true, this._x, this._y);
            }
            this._moveIntoPlaceID = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    refreshWindowPosition() {
        this._moveIntoPlace();
    }

    disconnect() {
        for (let signalID of this._signalIDs) {
            this._window.disconnect(signalID);
        }
        if (this._moveIntoPlaceID) {
            GLib.source_remove(this._moveIntoPlaceID);
        }
        if (this._cancelFade) {
            this._cancelFade();
            this._cancelFade = null;
        }
        const actor = !this.windowUnmanaged ? this._window?.get_compositor_private?.() : null;
        if (actor && this._isDesktopIconsWindow) {
            actor.remove_transition('opacity');
            actor.set_scale(1, 1);
            actor.opacity = 255;
        }
        if (this._keepAtTop && !this.windowUnmanaged) {
            this._window.unmake_above();
        }
        this._window = null;
        this._waylandClient = null;
    }

    setWaylandClient(client) {
        this._waylandClient = client;
    }

    _parseTitle() {
        this._x = null;
        this._y = null;
        this._keepAtBottom = false;
        let keepAtTop = this._keepAtTop;
        this._keepAtTop = false;
        this._showInAllDesktops = false;
        this._hideFromWindowList = false;
        this._fixed = false;
        let title = this._window.get_title();
        if (title != null) {
            if ((title.length > 0) && (title[title.length - 1] == ' ')) {
                if ((title.length > 1) && (title[title.length - 2] == ' ')) {
                    title = '@!HTD';
                } else {
                    title = '@!H';
                }
            }
            let pos = title.search('@!');
            if (pos != -1) {
                let pos2 = title.search(';', pos);
                let coords;
                if (pos2 != -1) {
                    coords = title.substring(pos + 2, pos2).trim().split(',');
                } else {
                    coords = title.substring(pos + 2).trim().split(',');
                }
                try {
                    this._x = parseInt(coords[0]);
                    this._y = parseInt(coords[1]);
                } catch (e) {
                    console.log(`Exception ${e.message}.\n${e.stack}`);
                }
                try {
                    let extraChars = title.substring(pos + 2).trim().toUpperCase();
                    for (let char of extraChars) {
                        switch (char) {
                        case 'B':
                            this._keepAtBottom = true;
                            this._keepAtTop = false;
                            break;
                        case 'T':
                            this._keepAtTop = true;
                            this._keepAtBottom = false;
                            break;
                        case 'D':
                            this._showInAllDesktops = true;
                            break;
                        case 'H':
                            this._hideFromWindowList = true;
                            break;
                        case 'F':
                            this._fixed = true;
                            break;
                        }
                    }
                } catch (e) {
                    console.log(`Exception ${e.message}.\n${e.stack}`);
                }
            }
            // This string must match the one at desktopManager.js
            if (title.startsWith("Desktop Icons ")) {
                this._isDesktopIconsWindow = true;
                this._keepAtBottom = true;
                this._keepAtTop = false;
                this._showInAllDesktops = true;
                this._hideFromWindowList = true;
                this._fixed = true;
                const desktopIndex = parseInt(title.substring(14).trim());
                this._desktopIndex = Number.isInteger(desktopIndex) ? desktopIndex - 1 : null;
                const desktopData = this._X11Emulator.getMonitorData(this._desktopIndex);
                // The desktop window is sized to the usable area (monitor minus
                // panel margins), so it must be placed at the usable area origin.
                // Using the bare monitor origin put its top rows under the topbar.
                // No data yet (monitor list not pushed, or the monitor is gone):
                // leave it unplaced, refreshWindowsPosition() moves it later.
                if (desktopData) {
                    this._x = desktopData.x + (desktopData.marginLeft || 0);
                    this._y = desktopData.y + (desktopData.marginTop || 0);
                }
            }
            if (this._keepAtBottom && this._fixed && this._hideFromWindowList) {
                this._isDesktopIconsWindow = true;
            }
            if (this._waylandClient) {
                if (this._hideFromWindowList) {
                    this._waylandClient.hide_from_window_list(this._window);
                } else {
                    this._waylandClient.show_in_window_list(this._window);
                }
            }
            if (this._keepAtTop != keepAtTop) {
                if (this._keepAtTop) {
                    this._window.make_above();
                } else {
                    this._window.unmake_above();
                }
            }
            // No lower() here: _changedStatusCB() schedules refreshState(),
            // which lowers it from an idle.
            if (this._fixed && (this._x !== null) && (this._y !== null)) {
                this._window.move_frame(true, this._x, this._y);
            }
            if (!this._fadedIn && this._isDesktopIconsWindow) {
                const actor = this._window.get_compositor_private?.();
                if (actor) {
                    // Finish/clear Main.wm._mapWindow's scale+opacity transition
                    // synchronously and on the next microtask (GNOME 50.6's _mapWindow
                    // is async and awaits _waitForOverviewToHide() before calling ease()).
                    const suppressWmMap = () => {
                        if (this._fadedIn || !this._window || this.windowUnmanaged)
                            return;
                        const a = this._window.get_compositor_private?.();
                        if (!a)
                            return;
                        a.remove_all_transitions();
                        a.set_scale(1, 1);
                        a.opacity = 0;
                    };
                    suppressWmMap();
                    if (Main.wm?._mapping?.has?.(actor))
                        Promise.resolve().then(suppressWmMap);
                    if (!this._cancelFade) {
                        let cancelSettle = null;
                        let cancelFrame = null;
                        let overviewHiddenId = 0;
                        let cancelled = false;
                        const stop = () => {
                            cancelled = true;
                            if (overviewHiddenId) {
                                try { Main.overview.disconnect(overviewHiddenId); } catch {}
                                overviewHiddenId = 0;
                            }
                            cancelSettle?.();
                            cancelSettle = null;
                            cancelFrame?.();
                            cancelFrame = null;
                        };
                        this._cancelFade = stop;
                        if (Main.overview?.visible) {
                            overviewHiddenId = Main.overview.connect('hidden', () => {
                                overviewHiddenId = 0;
                                Promise.resolve().then(suppressWmMap);
                            });
                        }
                        cancelSettle = whenSettled(() => {
                            cancelSettle = null;
                            if (overviewHiddenId) {
                                try { Main.overview.disconnect(overviewHiddenId); } catch {}
                                overviewHiddenId = 0;
                            }
                            if (cancelled || !this._window || this.windowUnmanaged)
                                return;
                            const a = this._window.get_compositor_private?.();
                            if (!a)
                                return;
                            a.opacity = WARMUP_OPACITY;
                            cancelFrame = afterNextFrame(() => {
                                cancelFrame = null;
                                this._cancelFade = null;
                                if (cancelled || !this._window || this.windowUnmanaged)
                                    return;
                                const target = this._window.get_compositor_private?.();
                                if (!target)
                                    return;
                                this._fadedIn = true;
                                if (St.Settings.get().enable_animations) {
                                    target.ease({
                                        opacity: 255,
                                        duration: 320,
                                        mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                                    });
                                } else {
                                    target.opacity = 255;
                                }
                            }, 120);
                        }, 600);
                    }
                }
            }
            this._changedStatusCB(this);
        }
    }

    refreshState(checkWorkspace) {
        if (checkWorkspace && this._showInAllDesktops) {
            let currentWorkspace = global.workspace_manager.get_active_workspace();
            if (!this._window.located_on_workspace(currentWorkspace)) {
                this._window.change_workspace(currentWorkspace);
            }
        }
        if (this._keepAtBottom) {
            this._window.lower();
        }
    }

    get hideFromWindowList() {
        return this._hideFromWindowList;
    }

    get keepAtBottom() {
        return this._keepAtBottom;
    }
}

export class EmulateX11WindowType {
    /*
     This class makes all the heavy lifting for emulating WindowType.
     Just make one instance of it, call enable(), and whenever a window
     that you want to give "superpowers" is mapped, add it with the
     "addWindow" method. That's all.
     */
    constructor() {
        this._isX11 = Meta.is_wayland_compositor !== undefined &&
                      !Meta.is_wayland_compositor();
        this._windowList = [];
        this._pendingTitleCleanups = new Set();
        this._enableRefresh = true;
        this._waylandClient = null;
        this._monitorData = [];
    }

    setMonitorData(data) {
        this._monitorData = data;
    }

    getMonitorData(idx) {
        if (!Number.isInteger(idx) || idx < 0 || idx >= this._monitorData.length)
            return null;
        return this._monitorData[idx] ?? null;
    }

    setWaylandClient(client) {
        this._waylandClient = client;
        for (let window of this._windowList) {
            if (window.customJS_ding) {
                window.customJS_ding.setWaylandClient(this._waylandClient);
            }
        }
    }

    enable() {
        if (this._isX11) {
            return;
        }
        this._idWindowCreated = global.display.connect('window-created', (_d, window) => {
            if (!this._waylandClient || !this._waylandClient.query_window_belongs_to(window))
                return;
            const isDesktopTitle = () => {
                const t = window.get_title?.() ?? '';
                if (t.startsWith('Desktop Icons '))
                    return true;
                const pos = t.indexOf('@!');
                if (pos === -1)
                    return false;
                const flags = t.substring(pos + 2).toUpperCase();
                return flags.includes('B') && flags.includes('F');
            };
            const trySkip = () => {
                if (!isDesktopTitle())
                    return false;
                const actor = window.get_compositor_private?.();
                if (actor)
                    Main.wm?.skipNextEffect?.(actor);
                return true;
            };
            if (!trySkip()) {
                let tid = 0;
                let uid = 0;
                const cleanup = () => {
                    this._pendingTitleCleanups.delete(cleanup);
                    if (tid) {
                        try { window.disconnect(tid); } catch {}
                        tid = 0;
                    }
                    if (uid) {
                        try { window.disconnect(uid); } catch {}
                        uid = 0;
                    }
                };
                tid = window.connect('notify::title', () => {
                    if (trySkip())
                        cleanup();
                });
                uid = window.connect('unmanaged', cleanup);
                this._pendingTitleCleanups.add(cleanup);
            }
        });
        this._idMap = global.window_manager.connect_after('map', (obj, windowActor) => {
            let window = windowActor.get_meta_window();
            if (this._waylandClient && this._waylandClient.query_window_belongs_to(window)) {
                this.addWindow(window);
            }
            this._refreshWindows(false);
        });
        this._idDestroy = global.window_manager.connect_after('destroy', (wm, windowActor) => {
            // if a window is closed, ensure that the desktop doesn't receive the focus
            let window = windowActor.get_meta_window();
            if (window && (window.get_window_type() >= Meta.WindowType.DROPDOWN_MENU)) {
                return;
            }
            this._refreshWindows(true);
        });
        /* Something odd happens with "stick" when using popup submenus, so
           this implements the same functionality
         */
        this._switchWorkspaceId = global.window_manager.connect('switch-workspace', () => {
            this._refreshWindows(true);
        });

        /* But in Overview mode it is paramount to not change the workspace to emulate
           "stick", or the windows will appear
         */
        this._showingId = Main.overview.connect('showing', () => {
            this._enableRefresh = false;
        });

        this._hidingId = Main.overview.connect('hiding', () => {
            this._enableRefresh = true;
            this._refreshWindows(true);
        });

        // Enabled while the Overview is already up (cold login: GNOME's
        // startup animation opens it seconds before this module is built),
        // 'showing' fired before we listened. Left at true, the first map
        // refresh calls Main.activateWindow() on the desktop window, which
        // closes the Overview behind the user's back.
        this._enableRefresh = !Main.overview.visibleTarget;
    }

    disable() {
        if (this._isX11) {
            return;
        }
        if (this._activate_window_ID) {
            GLib.source_remove(this._activate_window_ID);
            this._activate_window_ID = null;
        }
        this._pendingCheckWorkspace = false;
        // Pre-map windows are not in _windowList yet, but their title watchers
        // still capture this instance across a lock/disable cycle.
        for (const cleanup of this._pendingTitleCleanups)
            cleanup();
        this._pendingTitleCleanups.clear();
        for (let window of this._windowList) {
            this._clearWindow(window);
        }
        this._windowList = [];

        // disconnect signals
        if (this._idWindowCreated) {
            global.display.disconnect(this._idWindowCreated);
            this._idWindowCreated = null;
        }
        if (this._idMap) {
            global.window_manager.disconnect(this._idMap);
            this._idMap = null;
        }
        if (this._idDestroy) {
            global.window_manager.disconnect(this._idDestroy);
            this._idDestroy = null;
        }
        if (this._switchWorkspaceId) {
            global.window_manager.disconnect(this._switchWorkspaceId);
            this._switchWorkspaceId = null;
        }
        if (this._showingId) {
            Main.overview.disconnect(this._showingId);
            this._showingId = null;
        }
        if (this._hidingId) {
            Main.overview.disconnect(this._hidingId);
            this._hidingId = null;
        }
        // This instance is reused across enable/disable cycles: if disabled
        // while the Overview was showing, 'hiding' never fires again, so
        // refreshes would stay suppressed after re-enable.
        this._enableRefresh = true;
    }

    addWindow(window, adopted = false) {
        if (this._isX11) {
            return;
        }
        if (window.get_meta_window) { // it is a MetaWindowActor
            window = window.get_meta_window();
        }
        // 'map' can fire again for the same window (hidden and shown); a
        // second ManageWindow would leave the first one's handlers connected.
        if (!window || window.customJS_ding) {
            return;
        }
        window.customJS_ding = new ManageWindow(window, this._waylandClient, this, () => {
            this._refreshWindows(true);
        }, adopted);
        this._windowList.push(window);
        window.customJS_ding.unmanagingID = window.connect('unmanaging', w => {
            if (w.customJS_ding)
                w.customJS_ding.windowUnmanaged = true;
        });
        window.customJS_ding.unmanagedID = window.connect('unmanaged', window => {
            window.customJS_ding.windowUnmanaged = true;
            this._clearWindow(window);
            this._windowList = this._windowList.filter(item => item !== window);
        });
    }

    /* disable() drops every ManageWindow, and a window that is already mapped
       gets no new 'map' after the next enable(). A helper adopted after a lock
       still has its windows on screen, so they are hooked here instead. */
    adoptDesktopWindows() {
        if (this._isX11 || !this._waylandClient) {
            return;
        }
        for (let actor of global.get_window_actors()) {
            const window = actor.get_meta_window();
            if (window && !window.customJS_ding && this._waylandClient.query_window_belongs_to(window)) {
                this.addWindow(window, true);
            }
        }
    }

    refreshWindowsPosition() {
        this._windowList.forEach(window => {
            if (!window.customJS_ding) return;
            window.customJS_ding.refreshWindowPosition();
        });
    }

    _clearWindow(window) {
        if (!window.customJS_ding) {
            return;
        }
        if (window.customJS_ding.unmanagingID)
            window.disconnect(window.customJS_ding.unmanagingID);
        window.disconnect(window.customJS_ding.unmanagedID);
        window.customJS_ding.disconnect();
        window.customJS_ding = null;
    }

    _refreshWindows(checkWorkspace) {
        // Requests are coalesced into one idle; remember whether any of them
        // asked for the workspace check, or a 'destroy' arriving while a
        // 'map' refresh is pending would be dropped.
        this._pendingCheckWorkspace = this._pendingCheckWorkspace || checkWorkspace;
        if (!this._activate_window_ID) {
            this._activate_window_ID = GLib.idle_add(GLib.PRIORITY_LOW, () => {
                const checkWorkspace = this._pendingCheckWorkspace;
                this._pendingCheckWorkspace = false;
                if (this._enableRefresh) {
                    for (let window of this._windowList) {
                        if (!window.customJS_ding) continue;
                        window.customJS_ding.refreshState(checkWorkspace);
                    }
                    keepVideosUnder();
                    if (checkWorkspace) {
                        // activate the top-most window
                        const workspace = global.workspace_manager.get_active_workspace();
                        let windows = global.display.get_tab_list(Meta.TabList.NORMAL_ALL, workspace);
                        // 'mapped' stays false until Mutter has put the window
                        // in its stack (absent on older Mutter). Raising it
                        // before that trips "stack_position >= 0".
                        const shown = window => window.mapped !== false;
                        let anyActive = false;
                        // one that is about to appear takes the focus by itself
                        let pending = false;
                        for (let window of windows) {
                            // the list starts with windows that demand attention,
                            // also from other workspaces: do not switch there
                            if ((!window.customJS_ding || !window.customJS_ding._keepAtBottom) && !window.minimized &&
                                window.located_on_workspace(workspace)) {
                                if (!shown(window)) {
                                    pending = true;
                                    continue;
                                }
                                Main.activateWindow(window);
                                anyActive = true;
                                break;
                            }
                        }
                        if (!anyActive && !pending) {
                            for (let window of this._windowList) {
                                if (window.customJS_ding && !window.customJS_ding.windowUnmanaged &&
                                    window.customJS_ding._keepAtBottom && !window.minimized && shown(window)) {
                                    Main.activateWindow(window);
                                    break;
                                }
                            }
                        }
                    }
                }
                this._activate_window_ID = null;
                return GLib.SOURCE_REMOVE;
            });
        }
    }
};
