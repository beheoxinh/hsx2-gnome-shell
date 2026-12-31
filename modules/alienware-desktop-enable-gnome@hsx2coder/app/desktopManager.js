/* DING: Desktop Icons New Generation for GNOME Shell
 *
 * Copyright (C) 2019 Sergio Costas (rastersoft@gmail.com)
 * Based on code original (C) Carlos Soriano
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
/* exported DesktopManager */
'use strict';
const GLib = imports.gi.GLib;
const GLibUnix = imports.gi.GLibUnix;
const Gtk = imports.gi.Gtk;
const Gdk = imports.gi.Gdk;
const Gio = imports.gi.Gio;
const GioUnix = imports.gi.GioUnix;
const Pango = imports.gi.Pango;
const ByteArray = imports.byteArray;
const NAME_COLLATOR = new Intl.Collator(undefined, {sensitivity: 'accent', numeric: 'true'});

const FileItem = imports.fileItem;
const stackItem = imports.stackItem;
const DesktopGrid = imports.desktopGrid;
const DesktopIconsUtil = imports.desktopIconsUtil;
const Prefs = imports.preferences;
const Enums = imports.enums;
const NotifyX11UnderWayland = imports.notifyX11UnderWayland;
const DBusUtils = imports.dbusUtils;
const AskRenamePopup = imports.askRenamePopup;
const NewFolderDialog = imports.newFolderDialog;
const ShowErrorPopup = imports.showErrorPopup;
const TemplatesScriptsManager = imports.templatesScriptsManager;
const Thumbnails = imports.thumbnails;
const FileItemMenu = imports.fileItemMenu;
const AutoAr = imports.autoAr;
const SignalManager = imports.signalManager;
const FileUtils = imports.fileUtils;
const FileProgressManager = imports.fileProgressManager;
const LocalFileOps = imports.localFileOps;
const NewNames = imports.newNames;
const CutIcon = imports.cutIcon;
const Captions = imports.captions;
const MenuGlass = imports.menuGlass;
const GitStatus = imports.gitStatus;
const GitEmblems = imports.gitEmblems;

const Gettext = imports.gettext.domain('ding');

const _ = Gettext.gettext;

var DesktopManager = class {
    constructor(mainApp, dbusManager, desktopList, codePath, asDesktop, primaryIndex) {
        this.mainApp = mainApp;
        this._lastSelected = null;
        this.using_X11 = Gdk.Display.get_default().constructor.$gtype.name === 'GdkX11Display';
        if (asDesktop) {
            this.mainApp.hold(); // Don't close the application if there are no desktops
            this._hold_active = true;
            if (this.using_X11) {
                let usingWayland = GLib.getenv('XDG_SESSION_TYPE') == 'wayland';
                if (usingWayland) {
                    // the system is using Wayland, but GTK is using X11!!!!!!
                    DBusUtils.extensionControl.activate_action('disableTimer', null);
                    if (Prefs.desktopSettings.get_boolean('check-x11wayland')) {
                        this._notifyX11UnderWayland = new NotifyX11UnderWayland.NotifyX11UnderWayland(doNotShowAnymore => {
                            this._notifyX11UnderWayland = null;
                            if (doNotShowAnymore) {
                                Prefs.desktopSettings.set_boolean('check-x11wayland', false);
                            }
                        });
                    }
                }
            } else {
                // if the problem is fixed and appears again, DING should show the message
                Prefs.desktopSettings.set_boolean('check-x11wayland', true);
            }
        }
        this._selectedFiles = null;
        this._popupCounter = 0;
        this._newFolderDialog = null;
        this.newFolderURI = null;

        this.dbusManager = dbusManager;
        this._autoAr = null;
        this.fileProgress = new FileProgressManager.FileProgressManager(this);

        this.templatesMonitor = new TemplatesScriptsManager.TemplatesScriptsManager(
            DesktopIconsUtil.getTemplatesDir(),
            TemplatesScriptsManager.TemplatesScriptsManagerFlags.HIDE_EXTENSIONS,
            this._newDocument.bind(this)
        );

        this._primaryIndex = primaryIndex;
        if (primaryIndex >= 0 && primaryIndex < desktopList.length) {
            this._primaryScreen = desktopList[primaryIndex];
        } else {
            this._primaryScreen = null;
        }
        this._clickX = 0;
        this._clickY = 0;
        this._dragList = null;
        this.dragItem = null;
        this.thumbnailLoader = new Thumbnails.ThumbnailLoader(this, codePath);
        this.cutIcon = new CutIcon.CutIcon(codePath);
        this._cutFiles = new Set();
        this._codePath = codePath;
        this._asDesktop = asDesktop;
        this._desktopList = desktopList;
        this._desktops = [];
        this._desktopFilesChanged = false;
        this._readingDesktopFiles = false;
        this._desktopDir = DesktopIconsUtil.getDesktopDir();
        // A new or cleaned-up home can lack the Desktop folder; query_info()
        // and monitor_directory() below would then throw, the helper would
        // exit and the shell would respawn it in a loop. Create it, as
        // xdg-user-dirs-update does.
        try {
            this._desktopDir.make_directory_with_parents(null);
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS))
                throw e;
        }
        this._desktopFsId = undefined;
        this._updateWritableByOthers();
        this._monitorDesktopDir = this._desktopDir.monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
        this._monitorDesktopDir.set_rate_limit(1000);
        this._monitorDesktopDir.connect('changed', (obj, file, otherFile, eventType) => this._updateDesktopIfChanged(file, otherFile, eventType));

        this.fileItemMenu = new FileItemMenu.FileItemMenu(this);
        if (Prefs.schemaGnomeDarkSettings) {
            if (this._checkApplyDarkModeSetting()) {
                Prefs.schemaGnomeDarkSettings.connect('changed', (obj, key) => {
                    if (key === 'color-scheme') {
                        this._checkApplyDarkModeSetting();
                    }
                });
            }
        }
        this._showHidden = Prefs.gtkSettings.get_boolean('show-hidden');
        this.showDropPlace = Prefs.desktopSettings.get_boolean('show-drop-place');
        this.useNemo = Prefs.desktopSettings.get_boolean('use-nemo');
        this.showLinkEmblem = Prefs.desktopSettings.get_boolean('show-link-emblem');
        this.darkText = Prefs.desktopSettings.get_boolean('dark-text-in-labels');
        this._settingsId = Prefs.desktopSettings.connect('changed', (obj, key) => {
            if (key == 'dark-text-in-labels')  {
                this.darkText = Prefs.desktopSettings.get_boolean('dark-text-in-labels');
                this._updateDesktop().catch(e => {
                    print(`Exception while updating Desktop after Dark Text changed: ${e.message}\n${e.stack}`);
                });
                return;
            }
            if (key == 'show-link-emblem') {
                this.showLinkEmblem = Prefs.desktopSettings.get_boolean('show-link-emblem');
                this._updateDesktop().catch(e => {
                    print(`Exception while updating Desktop after Show Emblems changed: ${e.message}\n${e.stack}`);
                });
                return;
            }
            if (key == 'use-nemo') {
                this.useNemo = Prefs.desktopSettings.get_boolean('use-nemo');
                return;
            }
            if (key == 'icon-size') {
                this._fileList.forEach(x => x.updateIcon());
                this._relayoutIcons();
                return;
            }
            if (key == Enums.SortOrder.ORDER) {
                this.doArrangeRadioButtons();
                if (this.keepStacked) {
                    this.doStacks(true);
                } else {
                    this.doSorts(true);
                }
                return;
            }
            if (key == 'unstackedtypes') {
                if (this.keepStacked) {
                    this.doStacks(true);
                }
                return;
            }
            if (key == 'keep-stacked') {
                this.keepStacked = Prefs.desktopSettings.get_boolean('keep-stacked');
                if (!this.keepStacked) {
                    this._unstack();
                } else {
                    this.doStacks(true);
                }
                return;
            }
            if (key == 'keep-arranged') {
                this.keepArranged = Prefs.desktopSettings.get_boolean('keep-arranged');
                if (this.keepArranged) {
                    this.doSorts(true);
                }
                return;
            }
            // Keys read on demand (menus, transfer cards, terminal, X11 popup,
            // background manager) need no desktop rebuild; text entries would
            // otherwise rebuild per keystroke.
            if (key == 'terminal-command' || key == 'open-with-enabled' ||
                key == 'open-with-label' || key == 'open-with-command' ||
                key == 'check-x11wayland' || key == 'use-native-progress' ||
                key == 'desktop-search' ||
                key == 'show-captions' || key == 'hide-caption-dates' || // followed by captions.js
                (key && (key.startsWith('transfer-') ||
                    key.startsWith('background-') ||
                    key.startsWith('context-'))))
                return;
            this.showDropPlace = Prefs.desktopSettings.get_boolean('show-drop-place');
            this._updateDesktop().catch(e => {
                print(`Exception while updating Desktop after Settings Changed: ${e.message}\n${e.stack}`);
            });
        });
        Prefs.gtkSettings.connect('changed', (obj, key) => {
            if (key == 'show-hidden') {
                this._showHidden = Prefs.gtkSettings.get_boolean('show-hidden');
                if (this._showHiddenMenuItem) {
                    this._showHiddenIcon.set_from_icon_name(
                        this._showHidden ? 'view-conceal-symbolic' : 'view-visible-symbolic',
                        Gtk.IconSize.MENU
                    );
                    this._showHiddenLabel.set_label(this._showHidden ? _('Hide Hidden Files') : _('Show Hidden Files'));
                }
                this._updateDesktop().catch(e => {
                    print(`Exception while updating Desktop after Hidden Settings Changed: ${e.message}\n${e.stack}`);
                });
            }
        });
        Prefs.nautilusSettings.connect('changed', (obj, key) => {
            if (key == 'show-image-thumbnails') {
                this._updateDesktop().catch(e => {
                    print(`Exception while updating Desktop after Nautilus Settings Changed: ${e.message}\n${e.stack}`);
                });
            }
        });
        this._gtkIconTheme = Gtk.IconTheme.get_default();
        this._gtkIconTheme.connect('changed', () => {
            this._updateDesktop().catch(e => {
                print(`Exception while updating Desktop after Gtk Icon Theme Change: ${e.message}\n${e.stack}`);
            });
        });
        this._volumeMonitor = Gio.VolumeMonitor.get();
        this._volumeMonitor.connect('mount-added', () => {
            this._updateDesktop().catch(e => {
                print(`Exception while updating Desktop after mount added: ${e.message}\n${e.stack}`);
            });
        });
        this._volumeMonitor.connect('mount-removed', () => {
            this._updateDesktop().catch(e => {
                print(`Exception while updating Desktop after mount removed: ${e.message}\n${e.stack}`);
            });
        });

        this.rubberBand = false;

        let cssProvider = new Gtk.CssProvider();
        cssProvider.load_from_file(Gio.File.new_for_path(GLib.build_filenamev([codePath, 'stylesheet.css'])));
        Gtk.StyleContext.add_provider_for_screen(Gdk.Screen.get_default(), cssProvider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);
        cssProvider = undefined;
        this._configureSelectionColor();
        this._menuGlass = new MenuGlass.MenuGlass(codePath);
        this._createDesktopBackgroundMenu();
        this._captionPlacesId = 0;
        this.captions = new Captions.Captions({
            onLayoutChanged: () => {
                this._relayoutIcons();
                this._updateCaptions();
            },
            onTextsChanged: () => this._updateCaptions(),
            onFolderChanged: (uri, contentsChanged) => {
                for (const item of this._everyItem()) {
                    if (item.uri !== uri)
                        continue;
                    if (contentsChanged)
                        item.onFolderContentsChanged();
                    else
                        item.updateCaptions();
                }
            },
        });
        this.gitEmblems = new GitEmblems.GitEmblems();
        this._gitStatus = new GitStatus.GitStatus(() => this._showGitStates());
        Prefs.desktopSettings.connect('changed::context-git-emblems', () => this._followGit());
        this._createGridWindows();

        DBusUtils.NautilusFileOperations2.connectToProxy('g-properties-changed', this._undoStatusChanged.bind(this));
        DBusUtils.GtkVfsMetadata.connectSignalToProxy('AttributeChanged', this._metadataChanged.bind(this));
        this._allFileList = null;
        this._fileList = [];
        this._forcedExit = false;
        this._updateDesktop().catch(e => {
            print(`Exception while Initiating Desktop: ${e.message}\n${e.stack}`);
        });

        this._scriptsList = [];

        this.ignoreKeys = [Gdk.KEY_space, Gdk.KEY_Shift_L, Gdk.KEY_Shift_R, Gdk.KEY_Control_L, Gdk.KEY_Control_R, Gdk.KEY_Caps_Lock, Gdk.KEY_Shift_Lock, Gdk.KEY_Meta_L, Gdk.KEY_Meta_R, Gdk.KEY_Alt_L, Gdk.KEY_Alt_R, Gdk.KEY_Super_L, Gdk.KEY_Super_R, Gdk.KEY_ISO_Level3_Shift, Gdk.KEY_ISO_Level5_Shift];


        // Check if Nautilus is available without spawning a subprocess
        if (!GLib.find_program_in_path('nautilus')) {
            this._errorWindow = new ShowErrorPopup.ShowErrorPopup(_('Nautilus File Manager not found'),
                _('The Nautilus File Manager is mandatory to work with Desktop Icons NG.'),
                true);
        }
        this._pendingDropFiles = {};
        if (this._asDesktop) {
            const signalAdd = GLibUnix.signal_add ?? GLibUnix.signal_add_full;
            this._sigtermID = signalAdd(GLib.PRIORITY_DEFAULT, 15, () => {
                GLib.source_remove(this._sigtermID);
                this.captions.destroy();
                this._gitStatus.destroy();
                this._keepCaptionPlaces([]);
                for (let desktop of this._desktops) {
                    desktop.destroy();
                }
                this._desktops = [];
                this._forcedExit = true;
                if (this._desktopEnumerateCancellable) {
                    this._desktopEnumerateCancellable.cancel();
                }
                if (this._hold_active) {
                    this.mainApp.release();
                    this._hold_active = false;
                }
                return false;
            });
        }
        if (this._asDesktop) {
            this._dbusAdvertiseUpdate();
        }
        let changeDesktopIconSettings = Gio.SimpleAction.new('changeDesktopIconSettings', null);
        changeDesktopIconSettings.connect('activate', () => Prefs.showPreferences());
        this.mainApp.add_action(changeDesktopIconSettings);
    }

    get autoAr() {
        return (this._autoAr ??= new AutoAr.AutoAr(this));
    }

    get desktopFsId() {
        if (this._desktopFsId === undefined)
            this._desktopFsId = this._desktopDir.query_info('id::filesystem', Gio.FileQueryInfoFlags.NONE, null).get_attribute_string('id::filesystem');
        return this._desktopFsId;
    }

    _queryInfoAsync(file, attributes, cancellable = null) {
        return new Promise((resolve, reject) => {
            file.query_info_async(attributes, Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_DEFAULT, cancellable, (obj, res) => {
                    try {
                        resolve(obj.query_info_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
        });
    }

    _metadataChanged(proxy, nameOwner, args) {
        let filepath = GLib.build_filenamev([GLib.get_home_dir(), args[1]]);
        if (this._desktopDir.get_path() === GLib.path_get_dirname(filepath)) {
            for (let fileItem of this.updateFileList()) {
                if (fileItem.path == filepath) {
                    fileItem.updatedMetadata();
                    break;
                }
            }
        }
    }

    updateFileList() {
        let updateFileList;
        if (this._allFileList && (this._allFileList.length > 0)) {
            updateFileList = this._allFileList;
        } else {
            updateFileList = this._fileList;
        }
        return updateFileList;
    }

    _dbusAdvertiseUpdate() {
        DBusUtils.extensionControl.connect('action-state-changed', (actionGroup, actionName, data) => {
            if (actionName == 'desktopGeometry') {
                this.updateGridWindows(data.recursiveUnpack());
            } else if (actionName == 'cutFiles') {
                this._setCutFiles(data.deepUnpack());
            }
        });
        DBusUtils.extensionControl.connect('action-added', (actionGroup, actionName) => {
            // this signal allows us to know when the action is available and we can read the initial value
            if (actionName == 'desktopGeometry') {
                let data = DBusUtils.extensionControl.get_action_state('desktopGeometry');
                this.updateGridWindows(data.recursiveUnpack());
            } else if (actionName == 'cutFiles') {
                this._setCutFiles(DBusUtils.extensionControl.get_action_state('cutFiles').deepUnpack());
            }
        });
        // This is required to trigger the 'action-added' signal
        DBusUtils.extensionControl.list_actions();
    }

    /* The shell extension follows the clipboard and sends the files on the
     * desktop that are cut, whoever cut them; see _publishCutFiles() there. */
    _setCutFiles(uris) {
        this._cutFiles = new Set(uris);
        this._showCutFiles();
    }

    _showCutFiles() {
        for (const item of this._everyItem())
            item.setCut(this._cutFiles.has(item.uri));
    }

    _everyItem() {
        // files folded into a stack are only in _allFileList
        return [...new Set([...this._fileList, ...this._allFileList ?? []])];
    }

    _updateCaptions() {
        for (const item of this._everyItem())
            item.updateCaptions();
        this._followFolders();
    }

    _followFolders() {
        this.captions.followFolders(this._everyItem()
            .filter(item => item.isDirectory)
            .map(item => ({uri: item.uri, file: item.file, id: item.folderId})));
    }

    /* The git emblems, as in Nautilus: files and folders only, not the icons
     * for Home, Trash, drives and stacks. */
    _followGit() {
        const shown = Prefs.desktopSettings.get_boolean('context-git-emblems');
        this._gitStatus.sync(shown
            ? this._everyItem().filter(item => !item.isSpecial && !item.isStackMarker)
                .map(item => ({uri: item.uri, file: item.file}))
            : []);
        this._showGitStates();
    }

    _showGitStates() {
        for (const item of this._everyItem())
            item.setGitState(this._gitStatus.getState(item.uri));
    }

    // For when the size of the cells changes
    _relayoutIcons() {
        this._fileList.forEach(x => x.removeFromGrid(false));
        for (let desktop of this._desktops) {
            desktop.resizeGrid();
        }
        this._placeAllFilesOnGrids(true);
    }

    /* Captions need larger cells. A desktop with more icons than that keeps the
     * plain cells: its icons would end up on another monitor, or nowhere. */
    _checkCaptionRoom() {
        const wasShown = this.captions.shown;
        this.captions.haveRoom = this._haveRoomForCaptions();
        if (this.captions.shown === wasShown)
            return;
        for (const desktop of this._desktops)
            desktop.resizeGrid();
        this._updateCaptions();
    }

    _haveRoomForCaptions() {
        if (!this.captions.wanted || this._desktops.length === 0)
            return true;
        const cellSize = this.captions.getCellSize(true);
        const items = this._everyItem();
        const places = items.map(item => item.savedCoordinatesFor?.(true)).filter(place => place);
        let total = 0;
        for (const desktop of this._desktops) {
            const [columns, rows] = desktop.countCells(cellSize);
            if (places.filter(([x, y]) => desktop.containsPoint(x, y)).length > columns * rows)
                return false;
            total += columns * rows;
        }
        return items.length <= total;
    }

    /* Icons that had no place among the captions keep the one they got, but only
     * once the desktop has settled: at login its size still changes when the
     * panels appear. */
    _keepCaptionPlaces(fileItems) {
        if (this._captionPlacesId)
            GLib.source_remove(this._captionPlacesId);
        this._captionPlacesId = 0;
        if (fileItems.length === 0)
            return;
        this._captionPlacesId = GLib.timeout_add(GLib.PRIORITY_LOW, 5000, () => {
            this._captionPlacesId = 0;
            for (const fileItem of fileItems) {
                if (this._fileList.includes(fileItem) && !fileItem.hasCaptionCoordinates)
                    fileItem.savedCoordinates = fileItem.getCoordinates();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    updateGridWindows(newdesktoplist) {
        if ((newdesktoplist.length > 0) && ('primaryMonitor' in newdesktoplist[0])) {
            this._primaryIndex = newdesktoplist[0].primaryMonitor;
        }
        if (newdesktoplist.length != this._desktopList.length) {
            this._fileList.forEach(x => x.removeFromGrid(false));
            this._desktopList = newdesktoplist;
            if (this._primaryIndex >= 0 && this._primaryIndex < this._desktopList.length) {
                this._primaryScreen = this._desktopList[this._primaryIndex];
            } else {
                this._primaryScreen = null;
            }
            this._createGridWindows();
            this._placeAllFilesOnGrids(true);
            return;
        }
        let monitorschanged = [];
        let gridschanged = [];
        for (let index = 0; index < newdesktoplist.length; index++) {
            let area = newdesktoplist[index];
            let area2 = this._desktopList[index];
            if ((area.x != area2.x) ||
                (area.y != area2.y) ||
                (area.width != area2.width) ||
                (area.height != area2.height) ||
                (area.scaleFactor !== area2.scaleFactor) ||
                (area.monitorIndex != area2.monitorIndex)) {
                monitorschanged.push(index);
                gridschanged.push(index);
                continue;
            }
            if ((area.marginTop != area2.marginTop) ||
                (area.marginBottom != area2.marginBottom) ||
                (area.marginLeft != area2.marginLeft) ||
                (area.marginRight != area2.marginRight)) {
                if (!gridschanged.includes(index)) {
                    gridschanged.push(index);
                }
            }
        }
        if (gridschanged.length > 0) {
            this._fileList.forEach(x => x.removeFromGrid(false));
            for (let gridindex of gridschanged) {
                let desktop = this._desktops[gridindex];
                desktop.updateGridDescription(newdesktoplist[gridindex]);
                // Margin-only changes (panel resized, topbar/taskbar appearing after
                // DING started) also change the usable area, so the window itself
                // must be resized and re-titled, not only the icon grid.
                desktop.resizeWindow();
                desktop.resizeGrid();
            }
            this._desktopList = newdesktoplist;
            this._placeAllFilesOnGrids(true);
        }
        if (this._primaryIndex >= 0 && this._primaryIndex < this._desktopList.length) {
            this._primaryScreen = this._desktopList[this._primaryIndex];
        } else {
            this._primaryScreen = null;
        }
    }

    _createGridWindows() {
        for (let desktop of this._desktops) {
            desktop.destroy();
        }
        this._desktops = [];
        for (let desktopIndex in this._desktopList) {
            let desktop = this._desktopList[desktopIndex];
            let desktopName;
            if (this._asDesktop) {
                // this name must match the one used in emulateX11WindowType
                desktopName = `Desktop Icons ${desktop.monitorIndex + 1}`;
            } else {
                desktopName = `DING ${desktop.monitorIndex + 1}`;
            }
            this._desktops.push(new DesktopGrid.DesktopGrid(this, desktopName, desktop, this._asDesktop));
        }
    }

    _configureSelectionColor() {
        this._contextWidget = new Gtk.WidgetPath();
        this._contextWidget.append_type(Gtk.Widget);

        this._styleContext = new Gtk.StyleContext();
        this._styleContext.set_path(this._contextWidget);
        this._styleContext.add_class('view');
        this._cssProviderSelection = new Gtk.CssProvider();
        this._styleContext.connect('changed', () => {
            Gtk.StyleContext.remove_provider_for_screen(Gdk.Screen.get_default(), this._cssProviderSelection);
            this._setSelectionColor();
        });
        this._setSelectionColor();
    }

    _setSelectionColor() {
        this.selectColor = this._styleContext.get_background_color(Gtk.StateFlags.SELECTED);
        let style = `.desktop-icons-selected {
            background-color: rgba(${this.selectColor.red * 255},${this.selectColor.green * 255}, ${this.selectColor.blue * 255}, 0.5);
            border-color: rgba(${this.selectColor.red * 255},${this.selectColor.green * 255}, ${this.selectColor.blue * 255}, 0);
        }
        .desktop-icons-keyboard-selected:not(:backdrop) {
            background-color: rgba(${this.selectColor.red * 255},${this.selectColor.green * 255}, ${this.selectColor.blue * 255}, 0.5);
            border-color: rgba(${this.selectColor.red * 255},${this.selectColor.green * 255}, ${this.selectColor.blue * 255}, 0.8);
        }`;
        this._cssProviderSelection.load_from_data(style);
        Gtk.StyleContext.add_provider_for_screen(Gdk.Screen.get_default(), this._cssProviderSelection, 600);
    }

    _checkApplyDarkModeSetting() {
        try {
            let displayGtkSettings = Gtk.Settings.get_for_screen(Gdk.Screen.get_default());
            displayGtkSettings.gtk_application_prefer_dark_theme = Prefs.schemaGnomeDarkSettings.get_string('color-scheme') === 'prefer-dark';
            return true;
        } catch (e) {
            return false;
        }
    }

    /* Writing a coordinate attribute makes the monitor emit ATTRIBUTE_CHANGED for
     * the file, and that event used to trigger a full desktop rescan (and redraw)
     * per write: one drag produced one rescan of its own echo. Remember when we
     * wrote, so the echo can be ignored. The window is short on purpose so that a
     * real external change made right after is still picked up by the next event. */
    noteOwnMetadataWrite() {
        this._ownMetadataWriteUntil = GLib.get_monotonic_time() + 500000;
    }

    _isOwnMetadataWrite() {
        return GLib.get_monotonic_time() < (this._ownMetadataWriteUntil ?? 0);
    }

    clearFileCoordinates(fileList, dropCoordinates) {
        for (let element of fileList) {
            let file = Gio.File.new_for_uri(element);
            if (!file.is_native() || !file.query_exists(null)) {
                if (dropCoordinates != null) {
                    this._pendingDropFiles[file.get_basename()] = dropCoordinates;
                }
                continue;
            }
            let info = new Gio.FileInfo();
            for (const name of Enums.POSITION_ATTRIBUTES)
                info.set_attribute_string(name, '');
            if (dropCoordinates != null) {
                info.set_attribute_string('metadata::nautilus-drop-position', `${dropCoordinates[0]},${dropCoordinates[1]}`);
            }
            try {
                this.noteOwnMetadataWrite();
                file.set_attributes_from_info(info, Gio.FileQueryInfoFlags.NONE, null);
            } catch (e) {}
        }
    }

    doMoveWithDragAndDrop(xOrigin, yOrigin, xDestination, yDestination) {
        let keepArranged = this.keepArranged || this.keepStacked;
        if (this.sortSpecialFolders && keepArranged) {
            return;
        }
        // Find the grid where the destination lies and aim towards the positive side, middle of grid to ensure drop in the grid
        let target = null;
        for (let desktop of this._desktops) {
            let grid = desktop.getGridAt(xDestination, yDestination, true);
            if (grid !== null) {
                [xDestination, yDestination] = desktop.pointOfCellFrom(...grid, 0, 0);
                target = desktop;
                break;
            }
        }
        let deltaX = xDestination - xOrigin;
        let deltaY = yDestination - yOrigin;
        // before anything leaves its cell
        const offsets = this._cellOffsets(this._fileList.filter(item => item.isSelected));
        const movedTo = item => {
            if (target?.variableRows && offsets.has(item))
                return target.pointOfCellFrom(xDestination, yDestination, ...offsets.get(item));
            const [x, y] = item.getCoordinates();
            return [x + deltaX, y + deltaY];
        };
        let fileItems = [];
        for (let item of this._fileList) {
            if (item.isSelected) {
                if (keepArranged) {
                    if (item.isSpecial) {
                        fileItems.push(item);
                        const place = movedTo(item);
                        item.removeFromGrid(false);
                        item.savedCoordinates = place;
                    } else {
                        continue;
                    }
                } else {
                    fileItems.push(item);
                    const place = movedTo(item);
                    item.removeFromGrid(false);
                    item.savedCoordinates = place;
                }
            }
        }
        // force to store the new coordinates
        this._addFilesToDesktop(fileItems, Enums.StoredCoordinates.OVERWRITE);
        fileItems = undefined;
        if (this.keepArranged) {
            this._updateDesktop().catch(e => {
                print(`Exception while doing move with drag and drop and keeping arranged: ${e.message}\n${e.stack}`);
            });
        }
    }

    onDragBegin(item) {
        this.dragItem = item;
    }

    /* How many [columns, rows] each icon is away from the dragged one, for
     * those on the same grid as it */
    _cellOffsets(items) {
        const grid = this.dragItem?.getCoordinates()[4];
        const origin = grid?.cellOf(this.dragItem);
        const offsets = new Map();
        for (const item of origin ? items : []) {
            const cell = grid.cellOf(item);
            if (cell)
                offsets.set(item, [cell[0] - origin[0], cell[1] - origin[1]]);
        }
        return offsets;
    }

    onDragMotion(x, y) {
        if (this.dragItem === null) {
            for (let desktop of this._desktops) {
                desktop.refreshDrag([[0, 0]], x, y);
            }
            return;
        }
        if (this._dragList === null) {
            let itemList = this.getCurrentSelection(false);
            if (!itemList) {
                return;
            }
            let [x1, y1, x2, y2, c] = this.dragItem.getCoordinates();
            let oX = x1;
            let oY = y1;
            this._dragList = [];
            const offsets = this._cellOffsets(itemList);
            for (let item of itemList) {
                [x1, y1, x2, y2, c] = item.getCoordinates();
                this._dragList.push([x1 - oX, y1 - oY, offsets.get(item)]);
            }
        }
        for (let desktop of this._desktops) {
            desktop.refreshDrag(this._dragList, x, y);
        }
    }

    onDragLeave() {
        this._dragList = null;
        for (let desktop of this._desktops) {
            desktop.refreshDrag(null, 0, 0);
        }
    }

    onDragEnd() {
        this.dragItem = null;
    }

    onDragDataReceived(context, xDestination, yDestination, selection, info, forceLocal, forceCopy) {
        this.onDragLeave();
        let fileList = DesktopIconsUtil.getFilesFromNautilusDnD(selection, info);
        if (forceLocal) {
            info = Enums.DndTargetInfo.DING_ICON_LIST;
        }
        switch (info) {
        case Enums.DndTargetInfo.DING_ICON_LIST:
            if (fileList.length != 0) {
                let [xOrigin, yOrigin, a, b, c] = this.dragItem.getCoordinates();
                this.doMoveWithDragAndDrop(xOrigin, yOrigin, xDestination, yDestination);
                Gtk.drag_finish(context, true, true, Gtk.get_current_event_time());
            }
            break;
        case Enums.DndTargetInfo.GNOME_ICON_LIST:
        case Enums.DndTargetInfo.URI_LIST:
            if (fileList.length != 0) {
                const desktopDir = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DESKTOP);
                if (!desktopDir) {
                    Gtk.drag_finish(context, false, false, Gtk.get_current_event_time());
                    break;
                }
                try {
                    this.clearFileCoordinates(fileList, [xDestination, yDestination]);
                    let data = Gio.File.new_for_uri(fileList[0]).query_info('id::filesystem', Gio.FileQueryInfoFlags.NONE, null);
                    let idFS = data.get_attribute_string('id::filesystem');
                    if ((this.desktopFsId == idFS) && !forceCopy) {
                        DBusUtils.RemoteFileOperations.MoveURIsRemote(fileList, `file://${desktopDir}`);
                        Gtk.drag_finish(context, true, true, Gtk.get_current_event_time());
                    } else {
                        DBusUtils.RemoteFileOperations.CopyURIsRemote(fileList, `file://${desktopDir}`);
                        Gtk.drag_finish(context, true, false, Gtk.get_current_event_time());
                    }
                } catch (e) {
                    console.error(e, 'DING DnD drop failed');
                    Gtk.drag_finish(context, false, false, Gtk.get_current_event_time());
                }
            } else {
                Gtk.drag_finish(context, false, false, Gtk.get_current_event_time());
            }
            break;
        case Enums.DndTargetInfo.TEXT_PLAIN:
            if (fileList.length != 0) {
                let dropCoordinates = [xDestination, yDestination];
                this.detectURLorText(fileList, dropCoordinates);
                Gtk.drag_finish(context, true, false, Gtk.get_current_event_time());
            } else {
                Gtk.drag_finish(context, false, false, Gtk.get_current_event_time());
            }
            break;

        default:
            Gtk.drag_finish(context, false, false, Gtk.get_current_event_time());
            break;
        }
    }

    detectURLorText(fileList, dropCoordinates) {
        /**
         *
         * @param str
         */
        function isValidURL(str) {
            var pattern = new RegExp('^(https|http|ftp|rtsp|mms)?:\\/\\/?' +
            '((([a-z\\d]([a-z\\d-]*[a-z\\d])*)\\.)+[a-z]{2,}|' +
            '((\\d{1,3}\\.){3}\\d{1,3}))' +
            '(\\:\\d+)?(\\/[-a-z\\d%_.~+]*)*' +
            '(\\?[;&a-z\\d%_.~+=-]*)?' +
            '(\\#[-a-z\\d_]*)?$', 'i');
            return !!pattern.test(str);
        }
        let text = fileList.toString();
        if (isValidURL(text)) {
            this.writeURLlinktoDesktop(text, dropCoordinates);
        } else {
            let filename = 'Dragged Text';
            let now = Date().valueOf().split(' ').join('').replace(/:/g, '-');
            filename = `${filename}-${now}`;
            DesktopIconsUtil.writeTextFileToDesktop(text, filename, dropCoordinates);
        }
    }

    writeURLlinktoDesktop(link, dropCoordinates) {
        let filename = link.split('?')[0];
        filename = filename.split('//')[1];
        filename = filename.split('/')[0];
        let now = Date().valueOf().split(' ').join('').replace(/:/g, '-');
        filename = `${filename}-${now}`;
        this.writeHTMLTypeLink(filename, link, dropCoordinates);
    }


    writeHTMLTypeLink(filename, link, dropCoordinates) {
        filename += '.html';
        let body = ['<html>', '<head>', `<meta http-equiv="refresh" content="0; url=${link}" />`, '</head>', '<body>', '</body>', '</html>'];
        body = body.join('\n');
        DesktopIconsUtil.writeTextFileToDesktop(body, filename, dropCoordinates);
    }

    fillDragDataGet(info) {
        let fileList = this.getCurrentSelection(false);
        if (fileList == null) {
            return null;
        }
        let atom;
        switch (info) {
        case Enums.DndTargetInfo.DING_ICON_LIST:
            atom = Gdk.atom_intern('x-special/ding-icon-list', false);
            break;
        case Enums.DndTargetInfo.GNOME_ICON_LIST:
            atom = Gdk.atom_intern('x-special/gnome-icon-list', false);
            break;
        case Enums.DndTargetInfo.URI_LIST:
            atom = Gdk.atom_intern('text/uri-list', false);
            break;
        default:
            return null;
        }
        let data = '';
        for (let fileItem of fileList) {
            data += fileItem.uri;
            if (info === Enums.DndTargetInfo.GNOME_ICON_LIST) {
                let coordinates = fileItem.getCoordinates();
                if (coordinates != null) {
                    data += `\r${coordinates[0]}:${coordinates[1]}:${coordinates[2] - coordinates[0] + 1}:${coordinates[3] - coordinates[1] + 1}`;
                }
            }
            data += '\r\n';
        }
        return [atom, data];
    }

    onPressButton(x, y, event, grid) {
        this._clickX = Math.floor(x);
        this._clickY = Math.floor(y);
        let button = event.get_button()[1];
        let state = event.get_state()[1];
        if (button == 1) {
            let shiftPressed = !!(state & Gdk.ModifierType.SHIFT_MASK);
            let controlPressed = !!(state & Gdk.ModifierType.CONTROL_MASK);
            if (!shiftPressed && !controlPressed) {
                // clear selection
                this.unselectAll();
            }
            this._startRubberband(x, y);
        }
        if (button == 3) {
            this._prepareMenu(grid);
            this._menu.popup_at_pointer(event);
        }
    }

    _prepareMenu(grid = null) {
        this._contextMenuMonitor = grid && typeof grid._monitor === 'number' ? grid._monitor : -1;
        this._syncNextBackgroundMenuItem();
        this._syncGitUiMenuItem();
        let templates = this.templatesMonitor.createMenu();
        // A replaced submenu is not destroyed by GTK: its window would stay.
        this._newDocumentItem.get_submenu()?.destroy();
        if (templates === null) {
            this._newDocumentItem.hide();
        } else {
            this._newDocumentItem.set_submenu(templates);
            this._newDocumentItem.show_all();
        }
        this._setPasteSensitive(false);
        this._pasteLinkMenuItem.visible = Prefs.nautilusSettings.get_boolean('show-create-link');
        this._syncUndoRedo();
        this._updateClipBoard();
    }

    _updateClipBoard(callback = null) {
        let atom = Gdk.Atom.intern('CLIPBOARD', false);
        let atom2 = Gdk.Atom.intern('x-special/gnome-copied-files', false);
        let clipboard = Gtk.Clipboard.get(atom);
        const serial = this._clipboardSerial = (this._clipboardSerial ?? 0) + 1;
        this._isCut = false;
        this._clipboardFiles = null;
        /*
            * Before Gnome Shell 40, St API couldn't access binary data in the clipboard, only text data. Also, the
            * original Desktop Icons was a pure extension, so it was limited to what Clutter and St offered. That was
            * the reason why Nautilus accepted a text format for CUT and COPY operations in the form
            *
            *     x-special/nautilus-clipboard
            *     OPERATION
            *     FILE_URI
            *     [FILE_URI]
            *     [...]
            *
            * In Gnome Shell 40, St was enhanced and now it supports binary data; that's why Nautilus migrated to a
            * binary format identified by the atom 'x-special/gnome-copied-files', where the CUT or COPY operation is
            * shared.
            *
            * To maintain compatibility, we first check if there's binary data in that atom, and if not, we check if
            * there is text data in the old format.
            */
        /*
         * Read the clipboard asynchronously. The previous synchronous calls
         * (wait_is_target_available / wait_for_contents / wait_for_text) run
         * a nested event loop and block the whole UI until the Wayland
         * selection round-trip finishes. Over RDP that round-trip goes
         * through the remote clipboard channel and can take seconds (or get
         * cancelled, logging "error reading selection buffer"), which made
         * the desktop context menu take ages to appear.
         */
        clipboard.request_contents(atom2, (clip, data) => {
            if (serial !== this._clipboardSerial)
                return;
            let contents = (data && data.get_data()) || null;
            if (contents && contents.length) {
                this._setClipboardContent(
                    `x-special/nautilus-clipboard\n${ByteArray.toString(contents)}\n`,
                );
                callback?.();
                return;
            }
            // no binary nautilus data on the clipboard: fall back to text
            clip.request_text((clip2, text) => {
                if (serial !== this._clipboardSerial)
                    return;
                if (text && !text.endsWith('\n')) {
                    text += '\n';
                }
                this._setClipboardContent(text);
                callback?.();
            });
        });
    }

    _setClipboardContent(text) {
        let [valid, isCut, files] = this._parseClipboardText(text);
        if (valid) {
            this._isCut = isCut;
            this._clipboardFiles = files;
        }
        this._setPasteSensitive(valid);
    }

    _setPasteSensitive(sensitive) {
        this._pasteMenuItem.set_sensitive(sensitive);
        this._pasteLinkMenuItem.set_sensitive(sensitive);
    }

    // Reads the clipboard, then tells whether it holds files.
    withClipboardFiles(callback) {
        this._updateClipBoard(() => callback(this._clipboardFiles !== null));
    }

    pasteInto(folder) {
        this._updateClipBoard(() => this._doPaste(this._clipboardFiles, this._isCut, folder));
    }

    // "Move to…" and "Copy to…"
    transferFiles(uris, folder, isCut) {
        this._doPaste(uris, isCut, folder);
    }

    // Links on the desktop to `uris`, named as Nautilus names them.
    createLinks(uris) {
        const folder = this._desktopDir.get_path();
        for (const uri of uris ?? []) {
            const target = Gio.File.new_for_uri(uri).get_path();
            if (target === null)
                continue;
            const path = NewNames.freePath(folder, NewNames.linkName(GLib.path_get_basename(target)));
            try {
                Gio.File.new_for_path(path).make_symbolic_link(target, null);
            } catch (e) {
                console.error(e, `Cannot link to ${target}`);
                this.dbusManager?.doNotify(_('Could not create the link'), e.message);
            }
        }
    }

    _consumeCutClipboard(files) {
        /* A cut is one-shot: its sources have just been moved, so a second paste
         * must not retry them. _prepareMenu() re-reads the system clipboard, so
         * clearing only the cached fields would be undone on the next menu open.
         * The shell extension empties the clipboard, and only if it still holds
         * this cut: the user may have copied something else during the move. */
        if (this._isCut && this._clipboardFiles?.join('\n') === files.join('\n')) {
            this._isCut = false;
            this._clipboardFiles = null;
            this._setPasteSensitive(false);
        }
        DBusUtils.extensionControl.activate_action('consumeCut', new GLib.Variant('as', files));
    }

    _syncUndoRedo() {
        if (!DBusUtils.RemoteFileOperations.isAvailable) {
            this._undoMenuItem.hide();
            this._redoMenuItem.hide();
            return;
        }
        switch (DBusUtils.RemoteFileOperations.UndoStatus()) {
        case Enums.UndoStatus.UNDO:
            this._undoMenuItem.show();
            this._redoMenuItem.hide();
            break;
        case Enums.UndoStatus.REDO:
            this._undoMenuItem.hide();
            this._redoMenuItem.show();
            break;
        default:
            this._undoMenuItem.hide();
            this._redoMenuItem.hide();
            break;
        }
    }

    _undoStatusChanged(proxy, properties, test) {
        if ('UndoStatus' in properties.deep_unpack()) {
            this._syncUndoRedo();
        }
    }

    _doUndo() {
        DBusUtils.RemoteFileOperations.UndoRemote();
    }

    _doRedo() {
        DBusUtils.RemoteFileOperations.RedoRemote();
    }

    showPopup() {
        this._popupCounter++;
    }

    hidePopup() {
        if (this._popupCounter > 0)
            this._popupCounter--;
        else
            console.log("Mismatched hidePopup() and showPopup() calls");
    }

    _getTopLeftIcon() {
        if (this._fileList.length == 0) {
            return null;
        }
        let currentCoords = null;
        let currentItem = null;
        for (let item of this._fileList) {
            const newCoords = item.getCoordinates();
            if ((currentCoords === null) || (newCoords[0] < currentCoords[0]) || (newCoords[1] < currentCoords[1])) {
                currentCoords = newCoords;
                currentItem = item;
            }
        }
        return currentItem;
    }

    _getBottomRightIcon() {
        if (this._fileList.length == 0) {
            return null;
        }
        let currentCoords = null;
        let currentItem = null;
        for (let item of this._fileList) {
            const newCoords = item.getCoordinates();
            if ((currentCoords === null) || (newCoords[0] > currentCoords[0]) || (newCoords[1] > currentCoords[1])) {
                currentCoords = newCoords;
                currentItem = item;
            }
        }
        return currentItem;
    }

    _setIconAsSelected(icon) {
        this._fileList.forEach(fileItem => fileItem.isKeyboardSelected = fileItem === icon);
    }

    _getLastKeyboardIcon() {
        if ((this._lastSelected !== null) && this._fileList.includes(this._lastSelected)) {
            this._setIconAsSelected(this._lastSelected);
            return this._lastSelected;
        }
        return null;
    }

    _getCurrentKeyboardIcon() {
        let currentKeyboardIcon = null;

        for (let fileItem of this._fileList) {
            if ((currentKeyboardIcon === null) && (fileItem.isKeyboardSelected)) {
                currentKeyboardIcon = fileItem;
            } else {
                if (fileItem.isKeyboardSelected) {
                    fileItem.isKeyboardSelected = false;
                }
            }
        }
        return currentKeyboardIcon;
    }

    onKeyRelease(event, grid) {
        if (this._popupCounter != 0)
            return false;
        const isCtrl = (event.get_state()[1] & Gdk.ModifierType.CONTROL_MASK) != 0;
        const isShift = (event.get_state()[1] & Gdk.ModifierType.SHIFT_MASK) != 0;
        const symbol = event.get_keyval()[1];
        if ((symbol == Gdk.KEY_Left) || (symbol == Gdk.KEY_Right) ||
           (symbol == Gdk.KEY_Up) || (symbol == Gdk.KEY_Down)) {
            let selected = this._getCurrentKeyboardIcon();
            // if there is no selected icon, select the last selected icon
            if (!selected) {
                selected = this._getLastKeyboardIcon();
                if (selected) {
                    return false;
                }
            }
            // if there is no last selected, or the last selected isn't in the desktop
            // (for example, because it was deleted), select the top-left icon.
            if (!selected) {
                selected = this._getTopLeftIcon();
                if (selected) {
                    selected.isKeyboardSelected = true;
                }
                this._lastSelected = selected;
                return false;
            }
            let selectedCoordinates = selected.getCoordinates();
            let index;
            let multiplier;
            switch (symbol) {
            case Gdk.KEY_Left:
                index = 0;
                multiplier = -1;
                break;
            case Gdk.KEY_Right:
                index = 0;
                multiplier = 1;
                break;
            case Gdk.KEY_Up:
                index = 1;
                multiplier = -1;
                break;
            case Gdk.KEY_Down:
                index = 1;
                multiplier = 1;
                break;
            }
            let newDistance = null;
            let newItem = null;
            for (let item of this._fileList) {
                let itemCoordinates = item.getCoordinates();
                if ((selectedCoordinates[index] * multiplier) >= (itemCoordinates[index] * multiplier)) {
                    continue;
                }
                let distance = Math.pow(selectedCoordinates[0] - itemCoordinates[0], 2) + Math.pow(selectedCoordinates[1] - itemCoordinates[1], 2);
                if ((newDistance === null) || (newDistance > distance)) {
                    newDistance = distance;
                    newItem = item;
                }
            }
            if (newItem === null) {
                newItem = selected;
            } else {
                selected.isKeyboardSelected = false;
                if (isCtrl || isShift) {
                    selected.setSelected();
                }
            }
            newItem.isKeyboardSelected = true;
            this._lastSelected = newItem;
            return false;
        }
        return false;
    }

    onKeyPress(window, event, grid) {
        if (this._popupCounter != 0) {
            return false;
        }

        const symbol = event.get_keyval()[1];
        const isCtrl = (event.get_state()[1] & Gdk.ModifierType.CONTROL_MASK) != 0;
        const isShift = (event.get_state()[1] & Gdk.ModifierType.SHIFT_MASK) != 0;
        const isAlt = (event.get_state()[1] & Gdk.ModifierType.MOD1_MASK) != 0;
        const selection = this.getCurrentSelection(false);
        if (symbol == Gdk.KEY_Home) {
            this._setIconAsSelected(this._getTopLeftIcon());
            return true;
        } else if (symbol == Gdk.KEY_End) {
            this._setIconAsSelected(this._getBottomRightIcon());
            return true;
        } else if (isCtrl && (symbol === Gdk.KEY_space)) {
            const selected = this._getCurrentKeyboardIcon();
            if (selected !== null) {
                selected.toggleSelected();
                return true;
            }
        } else if (isCtrl && isShift && ((symbol == Gdk.KEY_Z) || (symbol == Gdk.KEY_z))) {
            this._doRedo();
            return true;
        } else if (isCtrl && ((symbol == Gdk.KEY_Z) || (symbol == Gdk.KEY_z))) {
            this._doUndo();
            return true;
        } else if (isCtrl && ((symbol == Gdk.KEY_C) || (symbol == Gdk.KEY_c))) {
            this.doCopy();
            return true;
        } else if (isCtrl && ((symbol == Gdk.KEY_X) || (symbol == Gdk.KEY_x))) {
            this.doCut();
            return true;
        } else if (isCtrl && isShift && ((symbol == Gdk.KEY_M) || (symbol == Gdk.KEY_m))) {
            this.createLinks(selection?.filter(i => !i.isSpecial && !i.isStackMarker).map(i => i.uri));
            return true;
        } else if (isCtrl && ((symbol == Gdk.KEY_M) || (symbol == Gdk.KEY_m))) {
            this._updateClipBoard(() => this.createLinks(this._clipboardFiles));
            return true;
        } else if (isCtrl && (symbol == Gdk.KEY_period)) {
            const [item] = selection?.length === 1 ? selection : [];
            DesktopIconsUtil.launchTerminal(
                (item?.isDirectory && item.path) || this._desktopDir.get_path(), null);
            return true;
        } else if (isCtrl && ((symbol == Gdk.KEY_V) || (symbol == Gdk.KEY_v))) {
            // the clipboard read is asynchronous now: paste once it completes
            this._updateClipBoard(() => this._doPaste());
            return true;
        } else if (isCtrl && isShift && ((symbol == Gdk.KEY_I) || (symbol == Gdk.KEY_i))) {
            this._invertSelection();
            return true;
        } else if ((isAlt && (symbol == Gdk.KEY_Return)) ||
                   (isCtrl && ((symbol == Gdk.KEY_I) || (symbol == Gdk.KEY_i)))) {
            // with nothing selected: the desktop folder itself, as in Nautilus
            DBusUtils.RemoteFileOperations.ShowItemPropertiesRemote(
                this.getCurrentSelection(true) ?? [this._desktopDir.get_uri()], event.get_time());
            return true;
        } else if (isCtrl && ((symbol == Gdk.KEY_O) || (symbol == Gdk.KEY_o))) {
            if (selection) {
                this.fileItemMenu._doMultiOpen();
            }
            return true;
        } else if (symbol == Gdk.KEY_Return) {
            if (selection && (selection.length == 1)) {
                selection[0].doOpen();
                return true;
            }
        } else if (symbol == Gdk.KEY_Delete) {
            if (isShift) {
                this.doDeletePermanently();
            } else {
                this.doTrash();
            }
            return true;
        } else if (symbol == Gdk.KEY_F2) {
            if (selection && (selection.length == 1)) {
                // Support renaming other grids file items.
                this.doRename(selection[0]);
                return true;
            }
        } else if (selection && symbol == Gdk.KEY_space) {
            // Support previewing other grids file items.
            DBusUtils.RemoteFileOperations.ShowFileRemote(selection[0].uri, 0, true);
            return true;
        } else if (isCtrl && ((symbol == Gdk.KEY_A) || (symbol == Gdk.KEY_a))) {
            this._selectAll();
            return true;
        } else if ((symbol == Gdk.KEY_F5) || (isCtrl && ((symbol == Gdk.KEY_R) || (symbol == Gdk.KEY_r)))) {
            this._gitStatus.refresh();
            this._updateDesktop().catch(e => {
                print(`Exception while updating Desktop after pressing F5: ${e.message}\n${e.stack}`);
            });
            return true;
        } else if (isCtrl && ((symbol == Gdk.KEY_H) || (symbol == Gdk.KEY_h))) {
            Prefs.gtkSettings.set_boolean('show-hidden', !this._showHidden);
            return true;
        } else if (isCtrl && ((symbol == Gdk.KEY_F) || (symbol == Gdk.KEY_f))) {
            // 'desktop-search' off: no Find Files dialog, from Ctrl+F or typing.
            if (!Prefs.desktopSettings.get_boolean('desktop-search')) {
                return false;
            }
            this.findFiles(window);
            return true;
        } else if (symbol == Gdk.KEY_Escape) {
            this.unselectAll();
            if (this.searchString) {
                this.searchString = null;
            }
            return true;
        } else if (isCtrl && isShift && ((symbol == Gdk.KEY_N) || (symbol == Gdk.KEY_n))) {
            this.askNewFolder();
            return true;
        } else if ((symbol == Gdk.KEY_Menu) || ((symbol == Gdk.KEY_F10) && (isShift))) {
            if (selection) {
                this.fileItemMenu.showMenu(selection[0], event, true);
            } else {
                this._prepareMenu(grid);
                this._menu.popup_at_pointer(event);
            }
            return true;
        } else if (isCtrl && (symbol == Gdk.KEY_plus)) {
            Prefs.increase_icon_size();
            return true;
        } else if (isCtrl && (symbol == Gdk.KEY_minus)) {
            Prefs.decrease_icon_size();
            return true;
        } else {
            if (this.ignoreKeys.includes(symbol) ||
                !Prefs.desktopSettings.get_boolean('desktop-search')) {
                return false;
            }
            let key = String.fromCharCode(Gdk.keyval_to_unicode(symbol));
            if (this.keypressTimeoutID && this.searchString) {
                this.searchString = this.searchString.concat(key);
            } else {
                this.searchString = key;
            }
            if (this.searchString != '') {
                let found = this.scanForFiles(this.searchString, false);
                if (found) {
                    if ((this.getNumberOfSelectedItems() >= 1) && !this.keypressTimeoutID) {
                        let windowError = new ShowErrorPopup.ShowErrorPopup(
                            _('Clear Current Selection before New Search'),
                            null,
                            true);
                        windowError.timeoutClose(2000);
                        return true;
                    }
                    this._refreshSearchTimeout();
                    this.findFiles(window, this.searchString);
                }
            }
            return true;
        }
        return false;
    }

    unselectAll() {
        this._fileList.map(f => {
            f.unsetSelected();
            f.isKeyboardSelected = false;
        });
    }

    _refreshSearchTimeout() {
        if (this.keypressTimeoutID) {
            GLib.source_remove(this.keypressTimeoutID);
            this.keypressTimeoutID = null;
        }
        if (Prefs.a11YKeyboard) {
            // if the user has enabled any keyboard assistive technology,
            // disable the timeout to hide the search window
            if (Prefs.a11YKeyboard.get_boolean('stickykeys-enable') ||
                Prefs.a11YKeyboard.get_boolean('slowkeys-enable') ||
                Prefs.a11YKeyboard.get_boolean('bouncekeys-enable') ||
                Prefs.a11YKeyboard.get_boolean('mousekeys-enable')) {
                    return;
            }
        }
        if (Prefs.a11YApplications) {
            // if the user has enabled the screen reader,
            // disable the timeout to hide the search window
            if (Prefs.a11YApplications.get_boolean('screen-reader-enabled')) {
                return;
            }
        }

        this.keypressTimeoutID = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
            this.searchString = null;
            this.keypressTimeoutID = null;
            if (this._findFileWindow) {
                this._findFileWindow.response(Gtk.ResponseType.OK);
            }
            return false;
        });
    }
    findFiles(window, text) {
        if (this._findFileWindow) {
            this._findFileWindow.present();
            return;
        }
        this._findFileWindow = new Gtk.Dialog({
            transientFor: window,
            use_header_bar: true,
            window_position: Gtk.WindowPosition.CENTER_ON_PARENT,
            resizable: false,
        });
        this._findFileButton = this._findFileWindow.add_button(_('OK'), Gtk.ResponseType.OK);
        this._findFileButton.sensitive = false;
        this._findFileWindow.add_button(_('Cancel'), Gtk.ResponseType.CANCEL);
        this._findFileWindow.set_modal(true);
        this._findFileWindow.set_title(_('Find Files on Desktop'));
        DesktopIconsUtil.windowHidePagerTaskbarModal(this._findFileWindow, true);
        let contentArea = this._findFileWindow.get_content_area();
        this._findFileTextArea = new Gtk.Entry();
        contentArea.pack_start(this._findFileTextArea, true, true, 5);
        contentArea = undefined;
        this._findFileSignalManager = new SignalManager.SignalManager();
        this._findFileSignalManager.connectSignal(this._findFileTextArea, 'activate', () => {
            if (this._findFileButton.sensitive) {
                this._findFileWindow.response(Gtk.ResponseType.OK);
            }
        });
        this._findFileSignalManager.connectSignal(this._findFileTextArea, 'changed', () => {
            let context = this._findFileTextArea.get_style_context();
            if (this.scanForFiles(this._findFileTextArea.text, true)) {
                this._findFileButton.sensitive = true;
                if (context.has_class('not-found')) {
                    context.remove_class('not-found');
                }
            } else {
                this._findFileButton.sensitive = false;
                this._findFileTextArea.error_bell();
                if (!context.has_class('not-found')) {
                    context.add_class('not-found');
                }
            }
            this._refreshSearchTimeout();
        });
        this._findFileTextArea.grab_focus_without_selecting();
        if (text) {
            this._findFileTextArea.set_text(text);
            this._findFileTextArea.set_position(text.length);
        } else {
            this.scanForFiles(null);
        }
        this._findFileWindow.show_all();
        this._findFileSignalManager.connectSignal(this._findFileWindow, 'close', () => {
            this._findFileWindow.response(Gtk.ResponseType.CANCEL);
        });
        this._findFileSignalManager.connectSignal(this._findFileWindow, 'response', (actor, retval) => {
            if (retval == Gtk.ResponseType.CANCEL) {
                this.unselectAll();
            }
            this._findFileSignalManager.disconnectAllSignals();
            this._findFileWindow.destroy();
            this._findFileWindow = null;
        });
    }

    scanForFiles(text, setselected) {
        let found = [];
        if (text && (text != '')) {
            found = this._fileList.filter(f => f.fileName.toLowerCase().includes(text.toLowerCase()) || f._label.get_text().toLowerCase().includes(text.toLowerCase()));
        }
        if (found.length != 0) {
            if (setselected) {
                this.unselectAll();
                found.map(f => f.setSelected());
            }
            return true;
        } else {
            return false;
        }
    }

    _createDesktopBackgroundMenu() {
        this._menu = DesktopIconsUtil.createDesktopMenu();

        let refreshItem = this._createIconMenuItem(_('Refresh'), 'view-refresh-symbolic');
        refreshItem.connect('activate', () => {
            try {
                if (DBusUtils.extensionControl) {
                    DBusUtils.extensionControl.activate_action('refreshGeometry', null);
                }
            } catch (err) {
                print(`Exception triggering refreshGeometry from Refresh menu: ${err.message}`);
            }
            // Re-apply the last known geometry to the windows, so Refresh also
            // realigns a window that ended up mispositioned or mis-sized.
            for (let desktop of this._desktops) {
                try {
                    desktop.resizeWindow();
                } catch (err) {
                    print(`Exception resizing desktop window from Refresh: ${err.message}`);
                }
            }
            this._gitStatus.refresh();
            this._updateDesktop().catch(e => {
                print(`Exception while updating Desktop after Refresh: ${e.message}\n${e.stack}`);
            });
        });
        this._menu.add(refreshItem);

        this._menu.add(new Gtk.SeparatorMenuItem());

        let newFolder = this._createIconMenuItem(_('New Folder'), 'folder-new-symbolic');
        newFolder.connect('activate', () => this.askNewFolder());
        this._menu.add(newFolder);

        this._newDocumentItem = this._createIconMenuItem(_('New Document'), 'document-new-symbolic');
        this._menu.add(this._newDocumentItem);

        this._menu.add(new Gtk.SeparatorMenuItem());

        this._pasteMenuItem = this._createIconMenuItem(_('Paste'), 'edit-paste-symbolic');
        this._pasteMenuItem.connect('activate', () => this._doPaste());
        this._menu.add(this._pasteMenuItem);

        this._pasteLinkMenuItem = this._createIconMenuItem(_('Paste as Link'), 'insert-link-symbolic');
        this._pasteLinkMenuItem.connect('activate', () => this.createLinks(this._clipboardFiles));
        this._menu.add(this._pasteLinkMenuItem);

        this._undoMenuItem = this._createIconMenuItem(_('Undo'), 'edit-undo-symbolic');
        this._undoMenuItem.connect('activate', () => this._doUndo());
        this._menu.add(this._undoMenuItem);

        this._redoMenuItem = this._createIconMenuItem(_('Redo'), 'edit-redo-symbolic');
        this._redoMenuItem.connect('activate', () => this._doRedo());
        this._menu.add(this._redoMenuItem);

        // starts with a separator of its own
        this._addSortingMenu();

        this._menu.add(new Gtk.SeparatorMenuItem());

        this._nextBackgroundMenuItem = this._createIconMenuItem(_('Next background'), 'media-skip-forward-symbolic');
        this._nextBackgroundMenuItem.connect('activate', () => this._onNextBackgroundClicked());
        this._menu.add(this._nextBackgroundMenuItem);

        this._showHiddenIcon = new Gtk.Image({
            icon_name: this._showHidden ? 'view-conceal-symbolic' : 'view-visible-symbolic',
            icon_size: Gtk.IconSize.MENU,
        });
        this._showHiddenLabel = new Gtk.Label({
            label: this._showHidden ? _('Hide Hidden Files') : _('Show Hidden Files'),
            xalign: 0,
        });
        let showHiddenBox = new Gtk.Box({orientation: Gtk.Orientation.HORIZONTAL, spacing: 6});
        showHiddenBox.pack_start(this._showHiddenIcon, false, false, 0);
        showHiddenBox.pack_start(this._showHiddenLabel, true, true, 0);
        this._showHiddenMenuItem = new Gtk.MenuItem();
        this._showHiddenMenuItem.add(showHiddenBox);
        this._showHiddenMenuItem.connect('activate', () => {
            Prefs.gtkSettings.set_boolean('show-hidden', !this._showHidden);
        });
        this._menu.add(this._showHiddenMenuItem);

        this._menu.add(new Gtk.SeparatorMenuItem());

        this._openTerminalMenuItem = this._createIconMenuItem(_('Open in Console'), 'utilities-terminal-symbolic');
        this._openTerminalMenuItem.connect('activate', () => this._onOpenTerminalClicked());
        this._menu.add(this._openTerminalMenuItem);

        // Shown by _prepareMenu() only when the desktop folder is in a git repository.
        this._gitUiTarget = null;
        this._openGitUiMenuItem = this._createIconMenuItem(DesktopIconsUtil.gitUiLabel(), this._gitUiIconName());
        this._openGitUiMenuItem.connect('activate', () => {
            if (this._gitUiTarget)
                DesktopIconsUtil.openInGitUi(this._gitUiTarget);
        });
        this._menu.add(this._openGitUiMenuItem);

        this._menu.add(new Gtk.SeparatorMenuItem());

        this._showDesktopInFilesMenuItem = this._createIconMenuItem(_('Show Desktop in Files'), 'folder-open-symbolic');
        this._showDesktopInFilesMenuItem.connect('activate', () => this._onOpenDesktopInFilesClicked());
        this._menu.add(this._showDesktopInFilesMenuItem);

        this._menu.show_all();
        this._prepareMenu();
    }

    _syncNextBackgroundMenuItem() {
        if (!this._nextBackgroundMenuItem)
            return;
        const bgEnabled = Prefs.desktopSettings.get_boolean('background-enabled');
        const menuEnabled = Prefs.desktopSettings.get_boolean('context-next-background');
        if (!bgEnabled || !menuEnabled) {
            this._nextBackgroundMenuItem.hide();
            return;
        }
        this._nextBackgroundMenuItem.show_all();

        let canAdvance = false;
        let parsedFromDbus = false;
        try {
            const variant = DBusUtils.extensionControl?.get_action_state?.('backgroundStatus');
            if (variant) {
                const raw = variant.deep_unpack();
                if (typeof raw === 'string' && raw) {
                    const status = JSON.parse(raw);
                    if (status.enabled &&
                        status.multiMonitor &&
                        Prefs.desktopSettings.get_string('background-next-scope') === 'current-monitor' &&
                        typeof this._contextMenuMonitor === 'number' &&
                        this._contextMenuMonitor >= 0) {
                        const mon = status.monitors?.find(m => m.index === this._contextMenuMonitor);
                        canAdvance = mon
                            ? (mon.count >= 2 || (mon.count === 1 && !mon.currentFile))
                            : Boolean(status.canAdvance);
                    } else {
                        canAdvance = Boolean(status.enabled && status.canAdvance);
                    }
                    parsedFromDbus = true;
                }
            }
        } catch {}

        if (!parsedFromDbus) {
            const hasFolder = Boolean(Prefs.desktopSettings.get_string('background-folder').trim());
            const hasPerMonitor = Prefs.desktopSettings.get_boolean('background-multi-monitor') &&
                Prefs.desktopSettings.get_boolean('background-per-monitor-folders');
            canAdvance = hasFolder || hasPerMonitor;
        }
        this._nextBackgroundMenuItem.set_sensitive(canAdvance);
    }

    // Git UI entry of the empty-space menu: shown only when the desktop folder
    // is in a git repository; its text follows git-ui-label.
    _syncGitUiMenuItem() {
        this._gitUiTarget = DesktopIconsUtil.gitUiTarget(this._desktopDir.get_path());
        if (this._gitUiTarget) {
            this._openGitUiMenuItem._iconMenuLabel.label = DesktopIconsUtil.gitUiLabel();
            this._openGitUiMenuItem.show_all();
        } else {
            this._openGitUiMenuItem.hide();
        }
    }

    _onNextBackgroundClicked() {
        try {
            if (DBusUtils.extensionControl) {
                const monitorIdx = typeof this._contextMenuMonitor === 'number'
                    ? this._contextMenuMonitor
                    : -1;
                DBusUtils.extensionControl.activate_action('nextBackground', new GLib.Variant('i', monitorIdx));
            }
        } catch (err) {
            print(`Exception triggering nextBackground from context menu: ${err.message}`);
        }
    }

    // Git icons are not in every theme: first one the current theme has.
    _gitUiIconName() {
        const theme = Gtk.IconTheme.get_default();
        return ['folder-git-symbolic', 'builder-vcs-git-symbolic', 'xsi-git-symbolic']
            .find(name => theme?.has_icon(name)) ?? 'folder-open-symbolic';
    }

    _createIconMenuItem(label, iconName) {
        let icon = new Gtk.Image({icon_name: iconName, icon_size: Gtk.IconSize.MENU});
        let lbl = new Gtk.Label({label: label, xalign: 0});
        let box = new Gtk.Box({orientation: Gtk.Orientation.HORIZONTAL, spacing: 6});
        box.pack_start(icon, false, false, 0);
        box.pack_start(lbl, true, true, 0);
        let item = new Gtk.MenuItem();
        item.add(box);
        // For entries whose text follows a setting (Git UI label).
        item._iconMenuLabel = lbl;
        return item;
    }

    _selectAll() {
        for (let fileItem of this._fileList) {
            if (fileItem.isAllSelectable) {
                fileItem.setSelected();
            }
        }
    }

    _invertSelection() {
        for (const fileItem of this._fileList) {
            const selected = fileItem.isSelected || fileItem.isKeyboardSelected;
            fileItem.isKeyboardSelected = false;
            if (selected) {
                fileItem.unsetSelected();
            } else if (fileItem.isAllSelectable) {
                fileItem.setSelected();
            }
        }
    }

    _onOpenDesktopInFilesClicked() {
        this.openFolder(this._desktopDir);
    }

    openFolder(folder) {
        const context = Gdk.Display.get_default().get_app_launch_context();
        context.set_timestamp(Gtk.get_current_event_time());
        Gio.AppInfo.launch_default_for_uri_async(folder.get_uri(),
            context, null,
            (source, result) => {
                try {
                    Gio.AppInfo.launch_default_for_uri_finish(result);
                } catch (e) {
                    console.log(`Error opening ${folder.get_path()} in Files: ${e.message}`);
                }
            }
        );
    }

    _onOpenTerminalClicked() {
        let desktopPath = this._desktopDir.get_path();
        DesktopIconsUtil.launchTerminal(desktopPath, null);
    }

    // Copies or moves `files` (URIs) into `folder`: by default what the
    // clipboard holds, to the desktop.
    async _doPaste(files = this._clipboardFiles, isCut = this._isCut, folder = this._desktopDir) {
        if (!files?.length)
            return;
        if (this._pasteInFlight)
            return;
        this._pasteInFlight = true;
        try {
        const folderUri = folder.get_uri();

        if (Prefs.desktopSettings.get_boolean('use-native-progress')) {
            // Nautilus answers once it has taken over the move, and its own
            // paste empties the clipboard at that same point.
            if (isCut)
                DBusUtils.RemoteFileOperations.MoveURIsRemote(files, folderUri,
                    (_result, error) => error || this._consumeCutClipboard(files));
            else
                DBusUtils.RemoteFileOperations.CopyURIsRemote(files, folderUri);
            return;
        }

        let progressItem = null;
        try {
            const count = files.length;
            const opType = isCut ? 'MOVE' : 'COPY';

            /* Overwrite confirm BEFORE any card: scan dest for collisions.
             * Nautilus-parity: Replace blocks the whole op until confirmed;
             * silent OVERWRITE would destroy data without asking.
             * What is already there replaces nothing: a move skips it, and a
             * copy gets a name of its own. */
            const conflicts = files.map(uri => Gio.File.new_for_uri(uri))
                .filter(file => !file.has_parent(folder))
                .map(file => file.get_basename()).filter(name => {
                try {
                    return folder.get_child(name).query_exists(null);
                } catch (_e) {
                    return false;
                }
            });
            if (conflicts.length && !(await this._confirmOverwrite(conflicts)))
                return;

            let opLabel;
            if (folder.equal(this._desktopDir)) {
                opLabel = isCut
                    ? _('Moving %d item(s) to Desktop\u2026')
                    : _('Copying %d item(s) to Desktop\u2026');
            } else {
                opLabel = (isCut
                    ? _('Moving %d item(s) to \u201c%s\u201d\u2026')
                    : _('Copying %d item(s) to \u201c%s\u201d\u2026'))
                    .replace('%s', () => folder.get_basename());
            }

            progressItem = this.fileProgress.addOperation(
                `paste_${Date.now()}`, opType, count,
                opLabel.replace('%d', String(count)));

            let success;
            const wasCut = isCut;
            if (wasCut) {
                success = await LocalFileOps.moveItemsWithProgress(
                    files, folderUri, progressItem);
            } else {
                success = await LocalFileOps.copyItemsWithProgress(
                    files, folderUri, progressItem);
            }

            if (success) {
                if (wasCut)
                    this._consumeCutClipboard(files);
                progressItem.setCompleted();
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
                    this._updateDesktop().catch(e =>
                        print(`Exception updating desktop after paste: ${e.message}`));
                    return false;
                });
            }
        } catch (e) {
            if (progressItem) {
                if (progressItem._endState === 'cancelled')
                    progressItem.setCancelled();
                else
                    progressItem.setError(e.message);
            }
            print(`Error during paste operation: ${e.message}\n${e.stack}`);
        }
        } finally {
            this._pasteInFlight = false;
        }
    }

    _confirmOverwrite(conflicts) {
        /* Modal overwrite confirm, Nautilus conflict-dialog parity
         * (Replace / Cancel). Resolves true only on Replace. */
        const names = conflicts.slice(0, 5).join('\n');
        const extra = conflicts.length > 5
            ? _('\n%d more…').replace('%d', String(conflicts.length - 5))
            : '';
        return this._showConfirmDialog({
            heading: conflicts.length > 1
                ? _('Replace %d existing files?').replace('%d', String(conflicts.length))
                : _('Replace existing file “%s”?').replace('%s', () => conflicts[0]),
            body: `${names}${extra}`,
            confirmLabel: _('Replace'),
            destructive: true,
            focusConfirm: false,
        });
    }

    _parseClipboardText(text) {
        if (text === null) {
            return [false, false, null];
        }

        let lines = text.split('\n');
        let [mime, action, ...files] = lines;

        if (mime != 'x-special/nautilus-clipboard') {
            return [false, false, null];
        }
        if (!['copy', 'cut'].includes(action)) {
            return [false, false, null];
        }
        let isCut = action == 'cut';

        /* Last line is empty due to the split */
        if (files.length <= 1) {
            return [false, false, null];
        }
        /* Remove last line */
        files.pop();

        return [true, isCut, files];
    }

    onMotion(x, y) {
        if (this.rubberBand) {
            this.x1 = Math.min(x, this.rubberBandInitX);
            this.x2 = Math.max(x, this.rubberBandInitX);
            this.y1 = Math.min(y, this.rubberBandInitY);
            this.y2 = Math.max(y, this.rubberBandInitY);
            this.selectionRectangle = new Gdk.Rectangle({'x': this.x1, 'y': this.y1, 'width': this.x2 - this.x1, 'height': this.y2 - this.y1});
            for (let grid of this._desktops) {
                grid.queue_draw();
            }
            for (let item of this._fileList) {
                let labelintersect = item.labelRectangle.intersect(this.selectionRectangle)[0];
                let iconintersect = item.iconRectangle.intersect(this.selectionRectangle)[0];
                if (labelintersect || iconintersect) {
                    item.setSelected();
                    item.touchedByRubberband = true;
                } else if (item.touchedByRubberband) {
                    item.unsetSelected();
                }
            }
        }
        return false;
    }

    onReleaseButton() {
        if (this.rubberBand) {
            this.rubberBand = false;
            this.selectionRectangle = null;
        }
        for (let grid of this._desktops) {
            grid.queue_draw();
        }
        return false;
    }

    _startRubberband(x, y) {
        this.rubberBandInitX = x;
        this.rubberBandInitY = y;
        this.rubberBand = true;
        for (let item of this._fileList) {
            item.touchedByRubberband = false;
        }
    }

    selected(fileItem, action) {
        switch (action) {
        case Enums.Selection.ALONE:
            if (!fileItem.isSelected) {
                for (let item of this._fileList) {
                    if (item === fileItem) {
                        item.setSelected();
                    } else {
                        item.unsetSelected();
                    }
                }
            }
            break;
        case Enums.Selection.WITH_SHIFT:
            fileItem.toggleSelected();
            break;
        case Enums.Selection.RIGHT_BUTTON:
            if (!fileItem.isSelected) {
                for (let item of this._fileList) {
                    if (item === fileItem) {
                        item.setSelected();
                    } else {
                        item.unsetSelected();
                    }
                }
            }
            break;
        case Enums.Selection.ENTER:
            if (this.rubberBand) {
                fileItem.setSelected();
            }
            break;
        case Enums.Selection.RELEASE:
            for (let item of this._fileList) {
                if (item === fileItem) {
                    item.setSelected();
                } else {
                    item.unsetSelected();
                }
            }
            break;
        }
    }

    _removeAllFilesFromGrids() {
        // With keep-stacked on, _fileList holds only what is drawn (stack
        // markers plus unstacked files); the files folded into a stack live
        // only in _allFileList and must be freed too, or every redraw of a
        // stacked desktop leaks them.
        const items = new Set(this._fileList);
        if (this._allFileList) {
            for (const fileItem of this._allFileList)
                items.add(fileItem);
            // stays non-null: doStacks() reads null as "not stacked yet"
            this._allFileList = [];
        }
        for (const fileItem of items) {
            fileItem.removeFromGrid(true);
        }
        this._fileList = [];
    }

    // Stack markers are rebuilt on every restack; the old ones are not in
    // _allFileList, so they are freed here instead of being dropped.
    _destroyStackMarkers(fileList) {
        for (const fileItem of fileList) {
            if (fileItem.isStackMarker)
                fileItem.removeFromGrid(true);
        }
    }

    async _updateDesktop() {
        if (this._readingDesktopFiles) {
            // just notify that the files changed while being read from the disk.
            this._desktopFilesChanged = true;
            if (this._desktopEnumerateCancellable && !this._forceDraw) {
                this._desktopEnumerateCancellable.cancel();
                this._desktopEnumerateCancellable = null;
            }
            return;
        }

        this._readingDesktopFiles = true;
        try {
            await this._readDesktopFiles();
        } catch (e) {
            // A throw (e.g. a synchronous enumerate failure) must not leave the
            // flag set: every later update would then only mark the desktop as
            // changed and never read it again.
            this._readingDesktopFiles = false;
            this._forceDraw = false;
            throw e;
        }
    }

    async _readDesktopFiles() {
        this._forceDraw = false;
        this._lastDesktopUpdateRequest = GLib.get_monotonic_time();
        let fileList = [];
        let readFailures = 0;
        /* eslint-disable no-await-in-loop */
        while (true) {
            this._desktopFilesChanged = false;
            if (!this._desktopDir.query_exists(null)) {
                fileList = [];
                break;
            }
            fileList = await this._doReadAsync();
            if (this._forcedExit) {
                return;
            }
            if (fileList !== null) {
                readFailures = 0;
                if (!this._desktopFilesChanged) {
                    break;
                }
                if (this._forceDraw) {
                    this._drawDesktop(fileList);
                    this._lastDesktopUpdateRequest = GLib.get_monotonic_time();
                } else {
                    // Superseded by the next read: these items were never
                    // drawn, so _removeAllFilesFromGrids() will not free them.
                    this._discardFileItems(fileList);
                }
            } else if (!this._desktopFilesChanged) {
                /* The read failed without the folder changing. Retrying forever keeps
                 * _readingDesktopFiles set and polls every 500 ms; give up instead, and
                 * the next change event on the desktop folder starts a new read. The
                 * current icons are left on screen. */
                readFailures++;
                if (readFailures >= 5) {
                    this._readingDesktopFiles = false;
                    this._forceDraw = false;
                    return;
                }
            }
            await DesktopIconsUtil.waitDelayMs(500);
            if ((GLib.get_monotonic_time() - this._lastDesktopUpdateRequest) > 1000000) {
                this._forceDraw = true;
            } else {
                this._forceDraw = false;
            }
        }
        this._readingDesktopFiles = false;
        this._forceDraw = false;
        this._drawDesktop(fileList);
    }

    // FileItems own GTK widgets, signal handlers and, for the Trash, a
    // directory monitor; only an explicit destroy releases them.
    _discardFileItems(fileList) {
        for (const fileItem of fileList) {
            try {
                fileItem.removeFromGrid(true);
            } catch (e) {
                print(`Failed to discard ${fileItem.uri}: ${e.message}`);
            }
        }
    }

    _doReadAsync() {
        if (this._desktopEnumerateCancellable) {
            this._desktopEnumerateCancellable.cancel();
        }
        const enumerateCancellable = new Gio.Cancellable();
        this._desktopEnumerateCancellable = enumerateCancellable;
        return new Promise((resolve, reject) => {
            this._desktopDir.enumerate_children_async(
                Enums.DEFAULT_ATTRIBUTES,
                Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_DEFAULT,
                enumerateCancellable,
                async (source, result) => {
                    let fileEnum = null;
                    let fileList = [];
                    try {
                        fileEnum = source.enumerate_children_finish(result);
                        if (this._desktopFilesChanged && !this._forceDraw) {
                            fileEnum.close(null);
                            resolve(null);
                            return;
                        }
                        for (let [newFolder, extras] of DesktopIconsUtil.getExtraFolders()) {
                            try {
                                fileList.push(new FileItem.FileItem(this,
                                    newFolder,
                                    await this._queryInfoAsync(newFolder, Enums.DEFAULT_ATTRIBUTES, enumerateCancellable),
                                    extras,
                                    null));
                            } catch (e) {
                                if (e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                                    throw e;
                                print(`Failed with ${e.message} while adding extra folder ${newFolder.get_uri()}\n${e.stack}`);
                            }
                        }
                        while (true) {
                            if (this._desktopFilesChanged && !this._forceDraw) {
                                fileEnum.close(null);
                                this._discardFileItems(fileList);
                                resolve(null);
                                return;
                            }
                            const infos = await fileEnum.next_files_async_promise(
                                32, GLib.PRIORITY_DEFAULT, enumerateCancellable);
                            if (!infos || infos.length === 0)
                                break;
                            for (let info of infos) {
                                if (!this._showHidden && (info.get_is_hidden() || info.get_is_backup())) {
                                    /* Hidden and not shown: skip it before a FileItem is built,
                                       which loads its icon, queues a thumbnail and creates GTK
                                       widgets only to destroy them again on every desktop reload.
                                       Its saved coordinates are still dropped, so that if the user
                                       enables showing hidden files they won't fight with other
                                       icons for the same place. */
                                    const positions = Enums.POSITION_ATTRIBUTES
                                        .filter(name => info.get_attribute_string(name));
                                    if (positions.length) {
                                        try {
                                            const clear = new Gio.FileInfo();
                                            positions.forEach(name => clear.set_attribute_string(name, ''));
                                            fileEnum.get_child(info).set_attributes_from_info(clear,
                                                Gio.FileQueryInfoFlags.NONE, null);
                                        } catch (e) {
                                            print(`Failed to clear the coordinates of hidden ${info.get_name()}: ${e.message}`);
                                        }
                                    }
                                    continue;
                                }
                                let fileItem = new FileItem.FileItem(this,
                                    fileEnum.get_child(info),
                                    info,
                                    Enums.FileType.NONE,
                                    null);
                                if (fileItem.isHidden && !this._showHidden) {
                                    /* if there are hidden files in the desktop and the user doesn't want to
                                        show them, remove the coordinates. This ensures that if the user enables
                                        showing them, they won't fight with other icons for the same place
                                    */
                                    if (fileItem.savedCoordinates) {
                                        // only overwrite them if needed
                                        fileItem.savedCoordinates = null;
                                    }
                                    fileItem.removeFromGrid(true);
                                    continue;
                                }
                                fileList.push(fileItem);
                                if (fileItem.dropCoordinates == null) {
                                    let basename = fileItem.file.get_basename();
                                    if (basename in this._pendingDropFiles) {
                                        fileItem.dropCoordinates = this._pendingDropFiles[basename];
                                        delete this._pendingDropFiles[basename];
                                    }
                                }
                            }
                        }
                        for (let [newFolder, extras, volume] of DesktopIconsUtil.getMounts(this._volumeMonitor)) {
                            try {
                                fileList.push(new FileItem.FileItem(this,
                                    newFolder,
                                    await this._queryInfoAsync(newFolder, Enums.DEFAULT_ATTRIBUTES, enumerateCancellable),
                                    extras,
                                    volume));
                            } catch (e) {
                                if (e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                                    throw e;
                                print(`Failed with ${e} while adding volume ${newFolder}`);
                            }
                        }
                        fileEnum.close(null);
                        resolve(fileList);
                        return;
                    } catch (e) {
                        // Items built before the failure own widgets and monitors
                        // that no one else will free; the enumerator holds the
                        // directory open. Release both, then report a failed read.
                        this._discardFileItems(fileList);
                        try {
                            fileEnum?.close(null);
                        } catch (_closeError) {}
                        resolve(null);
                    } finally {
                        if (this._desktopEnumerateCancellable === enumerateCancellable)
                            this._desktopEnumerateCancellable = null;
                    }
                }
            );
        });
    }

    _drawDesktop(fileList) {
        this._selectedFiles = this.getCurrentSelection(true);
        if (this._renameWindow) {
            // disconnect the popup from the fileItem to avoid it being
            // destroyed when the fileItem is removed from the desktop
            this._renameWindow.updateFileItem(null);
        }
        this._removeAllFilesFromGrids();
        this._fileList = fileList;
        this._showCutFiles();
        // Select the files that were selected before the repaint
        if (this._selectedFiles) {
            const selectedSet = new Set(this._selectedFiles);
            for (let fileItem of fileList) {
                if (selectedSet.has(fileItem.uri)) {
                    fileItem.setSelected();
                }
            }
        }
        if (this._renameWindow) {
            // assign the popover to the new fileItem
            let file = fileList.filter(f => f.fileName == this._renamingFile)[0];
            if (file) {
                file.setRenamePopup(this._renameWindow);
            } else {
                this._renameWindow.closeWindow();
            }
        }
        this._placeAllFilesOnGrids();
        this._followFolders();
        this._followGit();
        this.fileItemMenu.refreshedIcons();
        this._selectedFiles = null;
    }

    _placeAllFilesOnGrids(redisplay = false) {
        this.keepStacked = Prefs.desktopSettings.get_boolean('keep-stacked');
        this.keepArranged = Prefs.desktopSettings.get_boolean('keep-arranged');
        this.sortSpecialFolders = Prefs.desktopSettings.get_boolean('sort-special-folders');
        this._checkCaptionRoom();
        if (this.keepStacked) {
            this.doStacks(redisplay);
        } else if (this.keepArranged) {
            this.doSorts();
        } else {
            this._addFilesToDesktop(this._fileList, Enums.StoredCoordinates.PRESERVE);
        }
    }

    _addFilesToDesktop(fileList, storeMode) {
        if (this._desktops.length == 0) {
            return;
        }
        let outOfDesktops = [];
        let notAssignedYet = [];
        const moved = storeMode === Enums.StoredCoordinates.OVERWRITE;
        const inOrder = new Map();

        // First, add those icons that fit in the current desktops
        for (let fileItem of fileList) {
            if (fileItem.savedCoordinates == null) {
                notAssignedYet.push(fileItem);
                continue;
            }
            if (fileItem.dropCoordinates != null) {
                fileItem.dropCoordinates = null;
            }
            let [itemX, itemY] = fileItem.savedCoordinates;
            let addedToDesktop = false;
            for (let desktop of this._desktops) {
                if (desktop.getDistance(itemX, itemY) == 0) {
                    if (this.captions.shown && !moved) {
                        const others = inOrder.get(desktop) ?? [];
                        if (others.length >= desktop.freeCells) {
                            break;
                        }
                        others.push(fileItem);
                        inOrder.set(desktop, others);
                    } else {
                        desktop.addFileItemCloseTo(fileItem, itemX, itemY, storeMode);
                    }
                    addedToDesktop = true;
                    break;
                }
            }
            if (!addedToDesktop) {
                outOfDesktops.push(fileItem);
            }
        }
        for (const [desktop, fileItems] of inOrder) {
            desktop.addFileItemsInOrder(fileItems);
        }
        if (!moved) {
            this._keepCaptionPlaces([...inOrder.values()].flat().filter(fileItem => fileItem.hasCaptionCoordinates === false));
        }
        // Now, assign those icons that are outside the current desktops,
        // but have assigned coordinates
        for (let fileItem of outOfDesktops) {
            let minDistance = -1;
            let [itemX, itemY] = fileItem.savedCoordinates;
            let newDesktop = null;
            for (let desktop of this._desktops) {
                let distance = desktop.getDistance(itemX, itemY);
                if (distance == -1) {
                    continue;
                }
                if ((minDistance == -1) || (distance < minDistance)) {
                    minDistance = distance;
                    newDesktop = desktop;
                }
            }
            if (newDesktop == null) {
                print('Not enough space to add icons');
                break;
            } else {
                newDesktop.addFileItemCloseTo(fileItem, itemX, itemY, storeMode);
            }
        }
        // Finally, assign those icons that still don't have coordinates
        for (let fileItem of notAssignedYet) {
            let x, y;
            if (fileItem.dropCoordinates == null) {
                if (this._primaryScreen !== null) {
                    x = this._primaryScreen.x;
                    y = this._primaryScreen.y;
                } else {
                    x = 0;
                    y = 0;
                }
                storeMode = Enums.StoredCoordinates.ASSIGN;
            } else {
                [x, y] = fileItem.dropCoordinates;
                fileItem.dropCoordinates = null;
                storeMode = Enums.StoredCoordinates.OVERWRITE;
            }
            // The desktop containing the point (distance 0) if it has room,
            // else the nearest one that does. The old fallback took the
            // first desktop with room, so an icon dropped on a full monitor
            // could land on any other monitor instead of the adjacent one.
            let target = null;
            let targetDistance = -1;
            for (let desktop of this._desktops) {
                const distance = desktop.getDistance(x, y);
                if (distance === -1)
                    continue;
                if (target === null || distance < targetDistance) {
                    target = desktop;
                    targetDistance = distance;
                }
            }
            if (target === null)
                print('Not enough space to add icons');
            else
                target.addFileItemCloseTo(fileItem, x, y, storeMode);
        }
        for (const desktop of this._desktops)
            desktop.layoutRows();
    }

    _updateWritableByOthers() {
        let info = this._desktopDir.query_info(Gio.FILE_ATTRIBUTE_UNIX_MODE,
            Gio.FileQueryInfoFlags.NONE,
            null);
        this.unixMode = info.get_attribute_uint32(Gio.FILE_ATTRIBUTE_UNIX_MODE);
        let writableByOthers = (this.unixMode & Enums.S_IWOTH) != 0;
        if (writableByOthers != this.writableByOthers) {
            this.writableByOthers = writableByOthers;
            if (this.writableByOthers) {
                print('desktop-icons: Desktop is writable by others - will not allow launching any desktop files');
            }
            return true;
        } else {
            return false;
        }
    }

    _updateDesktopIfChanged(file, otherFile, eventType) {
        if (eventType == Gio.FileMonitorEvent.CHANGED) {
            // use only CHANGES_DONE_HINT
            return;
        }
        if (!this._showHidden && (file.get_basename()[0] == '.')) {
            // If the file is not visible, we don't need to refresh the desktop
            // Unless it is a hidden file being renamed to visible
            if (!otherFile || (otherFile.get_basename()[0] == '.')) {
                return;
            }
        }
        switch (eventType) {
        case Gio.FileMonitorEvent.MOVED_IN:
        case Gio.FileMonitorEvent.MOVED_CREATED:
            /* Remove the coordinates that could exist to avoid conflicts between
                   files that are already in the desktop and the new one
                 */
            try {
                let info = new Gio.FileInfo();
                for (const name of Enums.POSITION_ATTRIBUTES)
                    info.set_attribute_string(name, '');
                this.noteOwnMetadataWrite();
                file.set_attributes_from_info(info, Gio.FileQueryInfoFlags.NONE, null);
            } catch (e) {} // can happen if a file is created and deleted very fast
            break;
        case Gio.FileMonitorEvent.ATTRIBUTE_CHANGED:
            /* The desktop is what changed, and not a file inside it */
            if (file.get_uri() == this._desktopDir.get_uri()) {
                if (this._updateWritableByOthers()) {
                    this._updateDesktop().catch(e => {
                        print(`Exception while updating Desktop from Directory Monitor Attribute Change: ${e.message}\n${e.stack}`);
                    });
                }
                return;
            }
            // Our own coordinate write echoing back: the icon list already has it.
            if (this._isOwnMetadataWrite())
                return;
            break;
        }
        this._updateDesktop().catch(e => {
            print(`Exception while updating Desktop from Directory Monitor: ${e.message}\n${e.stack}`);
        });
    }

    _getClipboardText() {
        let selection = this.getCurrentSelection(true);
        if (selection) {
            return new GLib.Variant('as', selection);
        } else {
            return new GLib.Variant('as', []);
        }
    }

    /*
     * Due to a problem in the Clipboard API in Gtk3, it is not possible to do the CUT/COPY operation from
     * dynamic languages like Javascript, because one of the methods needed is marked as NOT INTROSPECTABLE
     *
     * https://discourse.gnome.org/t/missing-gtk-clipboard-set-with-data-in-gtk-3/6920
     *
     * The right solution is to migrate DING to Gtk4, where the whole API is available, but that is a very
     * big task, so in the meantime, we take advantage of the fact that the St API, in Gnome Shell, can put
     * binary contents in the clipboard, so we use DBus to notify that we want to do a CUT or a COPY operation,
     * passing the URIs as parameters, and delegate that to the DING Gnome Shell extension. This is easily done
     * with a GLib.SimpleAction.
     */
    doCopy() {
        DBusUtils.extensionControl.activate_action('doCopy', this._getClipboardText());
    }

    doCut() {
        // Home, Trash and drives cannot be moved, nor can a stack marker: it
        // is no file. The context menu offers Cut for none of them.
        const files = this._fileList.filter(i => (i.isSelected || i.isKeyboardSelected) &&
            !i.isSpecial && !i.isStackMarker).map(i => i.uri);
        DBusUtils.extensionControl.activate_action('doCut', new GLib.Variant('as', files));
    }

    doTrash() {
        const selection = this._fileList.filter(i => (i.isSelected || i.isKeyboardSelected) && !i.isSpecial).map(i =>
            i.file.get_uri());

        if (!selection.length)
            return;

        /* Local Gio trash with a real progress card: per-item trash_async,
         * cancellable, honest completion. No Nautilus DBus round-trip — that
         * path returns at dispatch and cannot report progress. */
        this._removeLocalWithCard(selection, 'trash');
    }

    doDeletePermanently() {
        const toDelete = this._fileList.filter(i => (i.isSelected || i.isKeyboardSelected) && !i.isSpecial).map(i =>
            i.file.get_uri());

        if (!toDelete.length) {
            if (this._fileList.some(i => (i.isSelected || i.isKeyboardSelected) && i.isTrash)) {
                this.doEmptyTrash();
            }
            return;
        }

        /* Confirm BEFORE the card exists (Nautilus confirm_delete_directly
         * parity); a card shown during a modal would be a ghost. */
        this._confirmDeleteDirectly(toDelete).then(ok => {
            if (ok)
                this._removeLocalWithCard(toDelete, 'delete');
        }).catch(e => print(`Exception during permanent delete: ${e.message}\n${e.stack}`));
    }

    doEmptyTrash(askConfirmation = true) {
        const proceed = () => {
            this._emptyTrashWithCard();
        };
        if (!askConfirmation) {
            proceed();
            return;
        }
        this._confirmEmptyTrash().then(ok => {
            if (ok)
                proceed();
        }).catch(e => print(`Exception during empty trash: ${e.message}\n${e.stack}`));
    }

    checkIfSpecialFilesAreSelected() {
        for (let item of this._fileList) {
            if (item.isSelected && item.isSpecial) {
                return true;
            }
        }
        return false;
    }

    _removeLocalWithCard(uriList, mode) {
        const opType = mode === 'trash' ? 'TRASH' : 'DELETE';
        const verb = mode === 'trash'
            ? _('Moving %d item(s) to Trash')
            : _('Deleting %d item(s)');
        const progressItem = this.fileProgress.addOperation(
            `${mode === 'trash' ? 'trash' : 'delete'}_${Date.now()}`,
            opType, uriList.length,
            verb.replace('%d', String(uriList.length)));
        LocalFileOps.removeItemsWithProgress(uriList, mode, progressItem)
            .then(success => {
                /* false = helper already setCancelled(); never overwrite. */
                if (success)
                    progressItem.setCompleted();
                this._refreshAfterOp(mode === 'trash' ? 'trash' : 'delete');
            })
            .catch(e => {
                if (progressItem._endState === 'cancelled')
                    progressItem.setCancelled();
                else
                    progressItem.setError(e.message || String(e));
                this._refreshAfterOp(mode === 'trash' ? 'trash' : 'delete');
            });
    }

    _displayNameForUri(uri) {
        const file = Gio.File.new_for_uri(uri);
        let name = null;
        try {
            const info = file.query_info(
                Gio.FILE_ATTRIBUTE_STANDARD_DISPLAY_NAME,
                Gio.FileQueryInfoFlags.NONE,
                null,
            );
            name = info.get_display_name();
        } catch {}
        if (!name)
            name = file.get_basename() || uri;
        if (name.length > 140)
            name = `${name.slice(0, 80)}…${name.slice(-50)}`;
        return name;
    }

    _showConfirmDialog({heading, body, confirmLabel, cancelLabel = _('Cancel'), destructive = true, focusConfirm = false}) {
        return new Promise(resolve => {
            const dialog = new Gtk.Window({
                type: Gtk.WindowType.TOPLEVEL,
                type_hint: Gdk.WindowTypeHint.DIALOG,
                modal: true,
                resizable: false,
                window_position: Gtk.WindowPosition.CENTER,
            });
            dialog.get_style_context().add_class('ding-alert-dialog');
            const titlebar = new Gtk.Box();
            titlebar.get_style_context().add_class('ding-alert-titlebar');
            dialog.set_titlebar(titlebar);

            const content = new Gtk.Box({
                orientation: Gtk.Orientation.VERTICAL,
                spacing: 0,
            });
            content.get_style_context().add_class('ding-alert-content');

            const headingLabel = new Gtk.Label({
                label: heading,
                wrap: true,
                wrap_mode: Pango.WrapMode.WORD_CHAR,
                justify: Gtk.Justification.CENTER,
                halign: Gtk.Align.CENTER,
                max_width_chars: 32,
            });
            headingLabel.get_style_context().add_class('ding-alert-heading');
            content.pack_start(headingLabel, false, false, 0);

            if (body) {
                const bodyLabel = new Gtk.Label({
                    label: body,
                    wrap: true,
                    wrap_mode: Pango.WrapMode.WORD_CHAR,
                    justify: Gtk.Justification.CENTER,
                    halign: Gtk.Align.CENTER,
                    max_width_chars: 40,
                    margin_top: 10,
                });
                bodyLabel.get_style_context().add_class('ding-alert-body');
                content.pack_start(bodyLabel, false, false, 0);
            }

            const actions = new Gtk.Box({
                orientation: Gtk.Orientation.HORIZONTAL,
                spacing: 12,
                homogeneous: true,
                margin_top: 22,
            });
            actions.get_style_context().add_class('ding-alert-actions');

            const cancelBtn = new Gtk.Button({label: cancelLabel});
            cancelBtn.get_style_context().add_class('ding-alert-cancel');
            const confirmBtn = new Gtk.Button({label: confirmLabel});
            if (destructive)
                confirmBtn.get_style_context().add_class('destructive-action');

            actions.pack_start(cancelBtn, true, true, 0);
            actions.pack_start(confirmBtn, true, true, 0);
            content.pack_start(actions, false, false, 0);
            dialog.add(content);

            let settled = false;
            const finish = ok => {
                if (settled)
                    return;
                settled = true;
                this.hidePopup();
                dialog.destroy();
                resolve(ok);
            };

            cancelBtn.connect('clicked', () => finish(false));
            confirmBtn.connect('clicked', () => finish(true));
            dialog.connect('delete-event', () => {
                finish(false);
                return true;
            });
            dialog.connect('key-press-event', (_w, event) => {
                const [, keyval] = event.get_keyval();
                if (keyval === Gdk.KEY_Escape) {
                    finish(false);
                    return true;
                }
                return false;
            });

            this.showPopup();
            DesktopIconsUtil.windowHidePagerTaskbarModal(dialog, true);
            dialog.show_all();
            const defaultBtn = focusConfirm ? confirmBtn : cancelBtn;
            defaultBtn.can_default = true;
            dialog.set_default(defaultBtn);
            defaultBtn.grab_focus();
        });
    }

    _confirmDeleteDirectly(toDelete) {
        const heading = toDelete.length === 1
            ? _('Permanently Delete “%s”?').replace('%s', this._displayNameForUri(toDelete[0]))
            : _('Permanently Delete %d Selected Items?').replace('%d', String(toDelete.length));
        return this._showConfirmDialog({
            heading,
            body: _('Permanently deleted items can not be restored'),
            confirmLabel: _('Delete'),
            destructive: true,
            focusConfirm: true,
        });
    }

    _confirmEmptyTrash() {
        return this._showConfirmDialog({
            heading: _('Empty Trash?'),
            body: _('All items in the Trash will be permanently deleted'),
            confirmLabel: _('Empty Trash'),
            destructive: true,
            focusConfirm: true,
        });
    }

    async _emptyTrashWithCard() {
        if (this._emptyTrashInFlight)
            return;
        this._emptyTrashInFlight = true;
        try {
        /* Enumerate trash dirs (one per mount) asynchronously so a large trash
         * or slow GVFS mount never freezes the desktop UI, then remove each
         * entry with honest per-entry progress. Explicit Promise wrappers are
         * used because trash:/// is a GVFS GDaemonFile (not _LocalFilePrototype). */
        const openEnum = dir => new Promise((resolve, reject) => {
            dir.enumerate_children_async(
                Gio.FILE_ATTRIBUTE_STANDARD_NAME, Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_DEFAULT, null, (src, res) => {
                    try {
                        resolve(src.enumerate_children_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                });
        });
        const nextBatch = en => new Promise((resolve, reject) => {
            en.next_files_async(200, GLib.PRIORITY_DEFAULT, null, (src, res) => {
                try {
                    resolve(src.next_files_finish(res));
                } catch (e) {
                    reject(e);
                }
            });
        });
        const closeEnum = en => new Promise(resolve => {
            en.close_async(GLib.PRIORITY_DEFAULT, null, (src, res) => {
                try {
                    src.close_finish(res);
                } catch {}
                resolve();
            });
        });

        const itemUris = [];
        let trashDir = Gio.File.new_for_uri('trash:///');
        let enumerator = null;
        try {
            enumerator = await openEnum(trashDir);
        } catch (e) {
            /* fallback: user trash dir only */
            trashDir = Gio.File.new_for_path(`${GLib.get_user_data_dir()}/Trash/files`);
            try {
                enumerator = await openEnum(trashDir);
            } catch (e2) {
                enumerator = null;
            }
        }
        if (enumerator) {
            try {
                for (;;) {
                    // eslint-disable-next-line no-await-in-loop
                    const batch = await nextBatch(enumerator);
                    if (!batch || !batch.length)
                        break;
                    for (const child of batch) {
                        /* FileInfo has no get_uri(); the URI must be built from the parent File. */
                        try {
                            itemUris.push(trashDir.get_child(child.get_name()).get_uri());
                        } catch (e) {
                            print(`Cannot build a URI for trash entry: ${e.message}`);
                        }
                    }
                }
            } catch (e) {
                print(`Error enumerating trash: ${e.message}`);
            } finally {
                await closeEnum(enumerator);
            }
        }
        if (!itemUris.length) {
            this._updateDesktop().catch(() => {});
            return;
        }
        const progressItem = this.fileProgress.addOperation(
            `emptytrash_${Date.now()}`, 'EMPTY_TRASH', itemUris.length,
            _('Emptying Trash…'));
        await LocalFileOps.removeItemsWithProgress(itemUris, 'delete', progressItem, true)
            .then(success => {
                /* false = helper already setCancelled(); never overwrite. */
                if (success)
                    progressItem.setCompleted();
                this._refreshAfterOp('empty-trash');
            })
            .catch(e => {
                if (progressItem._endState === 'cancelled')
                    progressItem.setCancelled();
                else
                    progressItem.setError(e.message || String(e));
                this._refreshAfterOp('empty-trash');
            });
        } finally {
            this._emptyTrashInFlight = false;
        }
    }

    _refreshAfterOp(_kind) {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            this._updateDesktop().catch(e =>
                print(`Exception updating desktop after transfer: ${e.message}`));
            return false;
        });
    }

    checkIfDirectoryIsSelected() {
        for (let item of this._fileList) {
            if ((item.isSelected || item.isKeyboardSelected) && item.isDirectory) {
                return true;
            }
        }
        return false;
    }

    getCurrentSelection(getUri) {
        let listToTrash = [];
        for (let fileItem of this._fileList) {
            if ((fileItem.isSelected) || (fileItem.isKeyboardSelected)) {
                if (getUri) {
                    listToTrash.push(fileItem.file.get_uri());
                } else {
                    listToTrash.push(fileItem);
                }
            }
        }
        if (listToTrash.length != 0) {
            return listToTrash;
        } else {
            return null;
        }
    }

    getNumberOfSelectedItems() {
        let count = 0;
        for (let item of this._fileList) {
            if ((item.isSelected) || (item.isKeyboardSelected)) {
                count++;
            }
        }
        return count;
    }

    getFileItemFromURI(uri) {
        for (let item of this._fileList) {
            if (uri == item.uri) {
                return item;
            }
        }
        return null;
    }

    doRename(fileItem) {
        if (!fileItem || !fileItem.canRename) {
            return;
        }
        this.unselectAll();
        if (!this._renameWindow) {
            this._renamingFile = fileItem.fileName;
            this._renameWindow = new AskRenamePopup.AskRenamePopup(this, fileItem, () => {
                this._renameWindow = null;
                this._renamingFile = null;
            });
        }
    }

    fileExistsOnDesktop(searchName) {
        const listOfFileNamesOnDesktop = this.updateFileList().map(f => f.fileName);
        if (listOfFileNamesOnDesktop.includes(searchName)) {
            return true;
        } else {
            return false;
        }
    }

    getDesktopUniqueFileName(fileName) {
        let fileParts = DesktopIconsUtil.getFileExtensionOffset(fileName);
        let i = 0;
        let newName = fileName;

        while (this.fileExistsOnDesktop(newName)) {
            i += 1;
            newName = `${fileParts.basename} ${i}${fileParts.extension}`;
        }
        return newName;
    }

    /* As in Nautilus, a folder is created only once its name has been
     * accepted. Resolves with its URI, or with null when nothing was made.
     * beforeCreate() runs between the two. */
    async askNewFolder({position = null, initialName = '', beforeCreate = null} = {}) {
        if (this._newFolderDialog) {
            this._newFolderDialog.present();
            return null;
        }
        // where the menu was opened, whatever is clicked while the dialog is up
        const place = position ?? [this._clickX, this._clickY];
        const desktopDir = DesktopIconsUtil.getDesktopDir();
        let name = null;
        this.showPopup();
        try {
            name = await new Promise(resolve => {
                this._newFolderDialog = new NewFolderDialog.NewFolderDialog({
                    initialName,
                    exists: child => desktopDir.get_child(child).query_exists(null),
                    onClose: resolve,
                });
            });
        } finally {
            this._newFolderDialog = null;
            this.hidePopup();
        }
        if (name === null)
            return null;
        beforeCreate?.();
        // its icon gets selected once it is there, as in Nautilus; a folder
        // made without asking ("Extract Here") does not
        this.newFolderURI = this.doNewFolder(place, name);
        return this.newFolderURI;
    }

    /* Creates the folder without asking. A taken name gets a number. */
    doNewFolder(position, baseName) {
        this.unselectAll();

        if (!position) {
            position = [this._clickX, this._clickY];
        }

        let newName = this.getDesktopUniqueFileName(baseName);
        // The icon list learns about a new folder only when the monitor fires,
        // so a second quick one gets the same name from
        // getDesktopUniqueFileName(). make_directory() is the real claim on the
        // name: on EXISTS, move on to the next suffix instead of failing.
        const fileParts = DesktopIconsUtil.getFileExtensionOffset(baseName);
        const desktopDir = DesktopIconsUtil.getDesktopDir();
        let dir = null;
        let suffix = 0;
        try {
            for (;;) {
                dir = desktopDir.get_child(newName);
                try {
                    dir.make_directory(null);
                    break;
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS) || suffix >= 100)
                        throw e;
                    suffix += 1;
                    newName = `${fileParts.basename} ${suffix}${fileParts.extension}`;
                }
            }
        } catch (e) {
            console.error(e, 'Failed to create folder');
            const header = _('Folder Creation Failed');
            const text = _('Error while trying to create a Folder');
            this.dbusManager.doNotify(header, text);
            return null;
        }
        try {
            const info = new Gio.FileInfo();
            info.set_attribute_string('metadata::nautilus-drop-position', `${position.join(',')}`);
            for (const name of Enums.POSITION_ATTRIBUTES)
                info.set_attribute_string(name, '');
            dir.set_attributes_from_info(info, Gio.FileQueryInfoFlags.NONE, null);
        } catch (e) {
            // the folder is there all the same, it only takes the first free place
            console.error(e, 'Failed to save the place of the new folder');
        }
        return dir.get_uri();
    }

    _newDocument(template) {
        const file = Gio.File.new_for_path(template);
        if ((file == null) || !file.query_exists(null)) {
            return;
        }

        const fullName = file.get_basename();
        const nameParts = DesktopIconsUtil.getFileExtensionOffset(fullName);
        const desktopDir = Gio.File.new_for_path(GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DESKTOP));
        // Read now: another click may move them before the copy finishes.
        const dropPosition = `${this._clickX},${this._clickY}`;

        // The icon list only learns about a new file when the monitor fires,
        // so a second quick "New Document" got the same name from it. The disk
        // check catches a copy that already landed; EXISTS below catches one
        // still in flight.
        const freeName = () => {
            let name = this.getDesktopUniqueFileName(fullName);
            for (let i = 1; i < 1000 && desktopDir.get_child(name).query_exists(null); i++)
                name = `${nameParts.basename} ${i}${nameParts.extension}`;
            return name;
        };

        const notifyFailure = e => {
            console.error(e, `Failed to create template ${e.message}`);
            const header = _('Template Creation Failed');
            const text = _('Error while trying to create a Document');
            this.dbusManager?.doNotify(header, text);
        };

        // Async: a synchronous copy of a large template froze the desktop
        // window (no redraw, no input) until it finished.
        const tryCopy = retriesLeft => {
            const destination = desktopDir.get_child(freeName());
            file.copy_async(destination, Gio.FileCopyFlags.NONE, GLib.PRIORITY_DEFAULT, null, null,
                (source, result) => {
                    try {
                        source.copy_finish(result);
                    } catch (e) {
                        if (retriesLeft > 0 && e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS))
                            tryCopy(retriesLeft - 1);
                        else
                            notifyFailure(e);
                        return;
                    }
                    try {
                        const info = new Gio.FileInfo();
                        info.set_attribute_string('metadata::nautilus-drop-position', dropPosition);
                        for (const name of Enums.POSITION_ATTRIBUTES)
                            info.set_attribute_string(name, '');
                        destination.set_attributes_from_info(info, Gio.FileQueryInfoFlags.NONE, null);
                    } catch (e) {
                        notifyFailure(e);
                        return;
                    }
                    // The monitor can report the new file before the drop
                    // position is written; the icon would then keep the first
                    // free cell instead of the clicked one.
                    this._updateDesktop().catch(e => {
                        print(`Exception while updating Desktop after New Document: ${e.message}\n${e.stack}`);
                    });
                });
        };
        tryCopy(3);
    }

    _addSortingMenu() {
        this._menu.add(new Gtk.SeparatorMenuItem());

        this._cleanUpMenuItem = this._createIconMenuItem(_('Arrange Icons'), 'view-grid-symbolic');
        this._cleanUpMenuItem.connect('activate', () => this._sortAllFilesFromGridsByPosition());
        this._menu.add(this._cleanUpMenuItem);

        this._ArrangeByMenuItem = this._createIconMenuItem(_('Arrange By...'), 'view-sort-ascending-symbolic');
        this._menu.add(this._ArrangeByMenuItem);
        this._addSortingSubMenu();
    }

    _addSortingSubMenu() {
        this._arrangeSubMenu = DesktopIconsUtil.createDesktopMenu();
        this._ArrangeByMenuItem.set_submenu(this._arrangeSubMenu);

        this._keepArrangedMenuItem = new Gtk.CheckMenuItem({label: _('Keep Arranged...')});
        Prefs.desktopSettings.bind('keep-arranged', this._keepArrangedMenuItem, 'active', 3);
        this._arrangeSubMenu.add(this._keepArrangedMenuItem);

        this._keepStackedMenuItem = new Gtk.CheckMenuItem({label: _('Keep Stacked by type...')});
        Prefs.desktopSettings.bind('keep-stacked', this._keepStackedMenuItem, 'active', 3);
        this._arrangeSubMenu.add(this._keepStackedMenuItem);
        this._keepArrangedMenuItem.bind_property('active', this._cleanUpMenuItem, 'sensitive', 6);

        this._sortSpecialFilesMenuItem = new Gtk.CheckMenuItem({label: _('Sort Home/Drives/Trash...')});
        Prefs.desktopSettings.bind('sort-special-folders', this._sortSpecialFilesMenuItem, 'active', 3);
        this._arrangeSubMenu.add(this._sortSpecialFilesMenuItem);

        this._arrangeSubMenu.add(new Gtk.SeparatorMenuItem());

        this._radioName = new Gtk.RadioMenuItem({label: _('Sort by Name')});
        this._arrangeSubMenu.add(this._radioName);
        this._radioDescName = new Gtk.RadioMenuItem({label: _('Sort by Name Descending')});
        this._radioDescName.join_group(this._radioName);
        this._arrangeSubMenu.add(this._radioDescName);
        this._radioTimeName = new Gtk.RadioMenuItem({label: _('Sort by Modified Time')});
        this._radioTimeName.join_group(this._radioName);
        this._arrangeSubMenu.add(this._radioTimeName);
        this._radioKindName = new Gtk.RadioMenuItem({label: _('Sort by Type')});
        this._radioKindName.join_group(this._radioName);
        this._arrangeSubMenu.add(this._radioKindName);
        this._radioSizeName = new Gtk.RadioMenuItem({label: _('Sort by Size')});
        this._radioSizeName.join_group(this._radioName);
        this._arrangeSubMenu.add(this._radioSizeName);
        this.doArrangeRadioButtons();
        this._radioName.connect('activate', () => {
            this.setIfActive(this._radioName, Enums.SortOrder.NAME);
        });
        this._radioDescName.connect('activate', () => {
            this.setIfActive(this._radioDescName, Enums.SortOrder.DESCENDINGNAME);
        });
        this._radioTimeName.connect('activate', () => {
            this.setIfActive(this._radioTimeName, Enums.SortOrder.MODIFIEDTIME);
        });
        this._radioKindName.connect('activate', () => {
            this.setIfActive(this._radioKindName, Enums.SortOrder.KIND);
        });
        this._radioSizeName.connect('activate', () => {
            this.setIfActive(this._radioSizeName, Enums.SortOrder.SIZE);
        });

        this._arrangeSubMenu.show_all();
    }

    onToggleStackUnstackThisTypeClicked(type, typeInList, unstackList) {
        if (!unstackList) {
            unstackList = Prefs.getUnstackList();
            typeInList = unstackList.includes(type);
        }
        if (typeInList) {
            let index = unstackList.indexOf(type);
            unstackList.splice(index, 1);
        } else {
            unstackList.push(type);
        }
        Prefs.setUnstackList(unstackList);
    }

    doStacks(restack) {
        if (restack) {
            for (let fileItem of this._fileList) {
                fileItem.removeFromGrid(false);
            }
        }
        if (!this.stackInitialCoordinates && !this._allFileList) {
            this._allFileList = [];
            this._saveStackInitialCoordinates();
            this._keepArrangedMenuItem.hide();
            this._cleanUpMenuItem.hide();
            restack = false;
        }
        this._sortAllFilesFromGridsByKindStacked(restack);
        this._reassignFilesToDesktop();
    }

    _unstack() {
        if (this.stackInitialCoordinates && this._allFileList) {
            this._fileList.forEach(f => f.removeFromGrid(false));
            this._destroyStackMarkers(this._fileList);
            this._restoreStackInitialCoordinates();
            this._fileList = this._allFileList;
            this._allFileList = null;
            this._keepArrangedMenuItem.show();
            this._cleanUpMenuItem.show();
            if (this.keepArranged) {
                this.doSorts();
            } else {
                this._addFilesToDesktop(this._fileList, Enums.StoredCoordinates.PRESERVE);
            }
        }
    }

    _saveStackInitialCoordinates() {
        this.stackInitialCoordinates = [];
        for (let fileItem of this._fileList) {
            this.stackInitialCoordinates.push([fileItem.fileName, fileItem.places]);
        }
    }

    _restoreStackInitialCoordinates() {
        if (this.stackInitialCoordinates && this.stackInitialCoordinates.length != 0) {
            const coordMap = new Map(this.stackInitialCoordinates);
            for (const fileItem of this._allFileList) {
                const places = coordMap.get(fileItem.fileName);
                if (places !== undefined) {
                    fileItem.places = places;
                }
            }
        }
        this.stackInitialCoordinates = null;
    }

    _makeStackTopMarkerFolder(type, list) {
        let stackAttribute = type.split('/')[1];
        let fileItem = new stackItem.stackItem(
            this,
            stackAttribute,
            type,
            Enums.FileType.STACK_TOP
        );
        list.push(fileItem);
    }

    _sortAllFilesFromGridsByKindStacked(restack) {
        /**
         *
         */
        function determineStackTopSizeOrTime() {
            for (let item of otherFiles) {
                if (item.isStackMarker) {
                    for (let unstackitem of stackedFiles) {
                        if (item.attributeContentType == unstackitem.attributeContentType) {
                            item.size = unstackitem.fileSize;
                            item.time = unstackitem.modifiedTime;
                            break;
                        }
                    }
                }
            }
        }

        let specialFiles = [];
        let directoryFiles = [];
        let validDesktopFiles = [];
        let otherFiles = [];
        let stackedFiles = [];
        let newFileList = [];
        let stackTopMarkerFolderList = [];
        let unstackList = Prefs.getUnstackList();
        if (this._allFileList && restack) {
            this._destroyStackMarkers(this._fileList);
            this._fileList = this._allFileList;
        }
        // Reused items keep last pass's flags; a type that gained or lost a
        // file must be classified afresh.
        for (const fileItem of this._fileList) {
            if (!fileItem.isStackMarker) {
                fileItem.isStackTop = false;
                fileItem.stackUnique = false;
            }
        }
        this._sortByName(this._fileList);
        for (let fileItem of this._fileList) {
            if (fileItem.isSpecial) {
                specialFiles.push(fileItem);
                continue;
            }
            if (fileItem.isDirectory) {
                directoryFiles.push(fileItem);
                continue;
            }
            if (fileItem._isValidDesktopFile) {
                validDesktopFiles.push(fileItem);
                continue;
            } else {
                let type = fileItem.attributeContentType;
                let stacked = false;
                for (let item of otherFiles) {
                    if (type == item.attributeContentType) {
                        stackedFiles.push(fileItem);
                        stacked = true;
                    }
                }
                if (!stacked) {
                    fileItem.isStackTop = true;
                    otherFiles.push(fileItem);
                }
                continue;
            }
        }
        for (let a of otherFiles) {
            let instack = false;
            for (let c of stackedFiles) {
                if (c.attributeContentType == a.attributeContentType) {
                    instack = true;
                    break;
                }
            }
            if (!instack) {
                a.stackUnique = true;
            }
            continue;
        }
        for (let item of otherFiles) {
            if (!item.stackUnique) {
                this._makeStackTopMarkerFolder(item.attributeContentType, stackTopMarkerFolderList);
                item.isStackTop = false;
                stackedFiles.push(item);
            }
            if (item.stackUnique) {
                stackTopMarkerFolderList.push(item);
            }
            item.updateIcon().catch(e => {
                print(`Exception while updating an icon: ${e.message}\n${e.stack}`);
            });
        }
        otherFiles = [];
        this._sortByName(specialFiles);
        this._sortByName(directoryFiles);
        this._sortByName(validDesktopFiles);
        this._sortByKindByName(stackedFiles);
        this._sortByKindByName(stackTopMarkerFolderList);
        otherFiles.push(...specialFiles);
        otherFiles.push(...validDesktopFiles);
        otherFiles.push(...directoryFiles);
        otherFiles.push(...stackTopMarkerFolderList);
        /**
         *
         * @param a
         * @param b
         */
        function bySize(a, b) {
            return  a.fileSize - b.fileSize;
        }
        /**
         *
         * @param a
         * @param b
         */
        function byTime(a, b) {
            return  a._modifiedTime - b._modifiedTime;
        }
        switch (Prefs.getSortOrder()) {
        case Enums.SortOrder.NAME:
            this._sortByName(otherFiles);
            break;
        case Enums.SortOrder.DESCENDINGNAME:
            this._sortByName(otherFiles);
            otherFiles.reverse();
            this._sortByName(stackedFiles);
            stackedFiles.reverse();
            break;
        case Enums.SortOrder.MODIFIEDTIME:

            stackedFiles.sort(byTime);
            determineStackTopSizeOrTime();
            otherFiles.sort(byTime);
            break;
        case Enums.SortOrder.KIND:
            break;
        case Enums.SortOrder.SIZE:
            stackedFiles.sort(bySize);
            determineStackTopSizeOrTime();
            otherFiles.sort(bySize);
            break;
        default:
            break;
        }
        for (let item of otherFiles) {
            newFileList.push(item);
            let itemtype = item.attributeContentType;
            for (let unstackitem of stackedFiles) {
                if (unstackList.includes(unstackitem.attributeContentType) && (unstackitem.attributeContentType == itemtype)) {
                    newFileList.push(unstackitem);
                }
            }
        }
        if (this._allFileList) {
            this._allFileList = this._fileList;
        }
        this._fileList = newFileList;
    }

    setIfActive(buttonname, choice) {
        if (buttonname.get_active()) {
            Prefs.setSortOrder(choice);
        }
    }

    _sortByName(fileList) {
        /**
         *
         * @param a
         * @param b
         */
        function byName(a, b) {
            // sort by label name instead of the the fileName or displayName so that the "Home" folder is sorted in the correct order
            // alphabetical sort taking into account accent characters & locale, natural language sort for numbers, ie 10.etc before 2.etc
            // other options for locale are best fit, or by specifying directly in function below for translators
            return NAME_COLLATOR.compare(a._label.get_text(), b._label.get_text());
        }
        fileList.sort(byName);
    }

    _sortByKindByName(fileList) {
        /**
         *
         * @param a
         * @param b
         */
        function byKindByName(a, b) {
            return a.attributeContentType.localeCompare(b.attributeContentType) ||
             NAME_COLLATOR.compare(a._label.get_text(), b._label.get_text());
        }
        fileList.sort(byKindByName);
    }

    _sortAllFilesFromGridsByName(order) {
        this._sortByName(this._fileList);
        if (order == Enums.SortOrder.DESCENDINGNAME) {
            this._fileList.reverse();
        }
        this._reassignFilesToDesktop();
    }

    _sortAllFilesFromGridsByPosition() {
        if (this.keepArranged) {
            return;
        }
        this._fileList.map(f => f.removeFromGrid(false));
        let cornerInversion = Prefs.get_start_corner();
        if (!cornerInversion[0] && !cornerInversion[1]) {
            this._fileList.sort((a, b) =>   {
                if (a._x1 < b._x1) {
                    return -1;
                }
                if (a._x1 > b._x1) {
                    return 1;
                }
                if (a._y1 < b._y1) {
                    return -1;
                }
                if (a._y1 > b._y1) {
                    return 1;
                }
                return 0;
            });
        }
        if (cornerInversion[0] && cornerInversion[1]) {
            this._fileList.sort((a, b) =>   {
                if (a._x1 < b._x1) {
                    return 1;
                }
                if (a._x1 > b._x1) {
                    return -1;
                }
                if (a._y1 < b._y1) {
                    return 1;
                }
                if (a._y1 > b._y1) {
                    return -1;
                }
                return 0;
            });
        }
        if (cornerInversion[0] && !cornerInversion[1]) {
            this._fileList.sort((a, b) =>   {
                if (a._x1 < b._x1) {
                    return 1;
                }
                if (a._x1 > b._x1) {
                    return -1;
                }
                if (a._y1 < b._y1) {
                    return -1;
                }
                if (a._y1 > b._y1) {
                    return 1;
                }
                return 0;
            });
        }
        if (!cornerInversion[0] && cornerInversion[1]) {
            this._fileList.sort((a, b) =>   {
                if (a._x1 < b._x1) {
                    return -1;
                }
                if (a._x1 > b._x1) {
                    return 1;
                }
                if (a._y1 < b._y1) {
                    return 1;
                }
                if (a._y1 > b._y1) {
                    return -1;
                }
                return 0;
            });
        }
        this._reassignFilesToDesktop();
    }

    _sortAllFilesFromGridsByModifiedTime() {
        /**
         *
         * @param a
         * @param b
         */
        function byTime(a, b) {
            return  a._modifiedTime - b._modifiedTime;
        }
        this._fileList.sort(byTime);
        this._reassignFilesToDesktop();
    }

    _sortAllFilesFromGridsBySize() {
        /**
         *
         * @param a
         * @param b
         */
        function bySize(a, b) {
            return  a.fileSize - b.fileSize;
        }
        this._fileList.sort(bySize);
        this._reassignFilesToDesktop();
    }

    _sortAllFilesFromGridsByKind() {
        let specialFiles = [];
        let directoryFiles = [];
        let validDesktopFiles = [];
        let otherFiles = [];
        let newFileList = [];
        for (let fileItem of this._fileList) {
            if (fileItem._isSpecial) {
                specialFiles.push(fileItem);
                continue;
            }
            if (fileItem._isDirectory) {
                directoryFiles.push(fileItem);
                continue;
            }
            if (fileItem._isValidDesktopFile) {
                validDesktopFiles.push(fileItem);
                continue;
            } else {
                otherFiles.push(fileItem);
                continue;
            }
        }
        this._sortByName(specialFiles);
        this._sortByName(directoryFiles);
        this._sortByName(validDesktopFiles);
        this._sortByKindByName(otherFiles);
        newFileList.push(...specialFiles);
        newFileList.push(...validDesktopFiles);
        newFileList.push(...directoryFiles);
        newFileList.push(...otherFiles);
        if (this._fileList.length == newFileList.length) {
            this._fileList = newFileList;
        }
        this._reassignFilesToDesktop();
    }

    _reassignFilesToDesktop() {
        if (!this.sortSpecialFolders) {
            this._reassignFilesToDesktopPreserveSpecialFiles();
            return;
        }
        for (let fileItem of this._fileList) {
            fileItem.savedCoordinates = null;
            fileItem.dropCoordinates = null;
        }
        this._addFilesToDesktop(this._fileList, Enums.StoredCoordinates.ASSIGN);
    }

    _reassignFilesToDesktopPreserveSpecialFiles() {
        let specialFiles = [];
        let otherFiles = [];
        let newFileList = [];
        for (let fileItem of this._fileList) {
            if (fileItem._isSpecial) {
                specialFiles.push(fileItem);
                continue;
            }
            if (!fileItem._isSpecial) {
                otherFiles.push(fileItem);
                fileItem.savedCoordinates = null;
                fileItem.dropCoordinates = null;
                continue;
            }
        }
        newFileList.push(...specialFiles);
        newFileList.push(...otherFiles);
        if (this._fileList.length == newFileList.length) {
            this._fileList = newFileList;
        }
        this._addFilesToDesktop(this._fileList, Enums.StoredCoordinates.PRESERVE);
    }

    doArrangeRadioButtons() {
        switch (Prefs.getSortOrder()) {
        case Enums.SortOrder.NAME:
            this._radioName.set_active(true);
            break;
        case Enums.SortOrder.DESCENDINGNAME:
            this._radioDescName.set_active(true);
            break;
        case Enums.SortOrder.MODIFIEDTIME:
            this._radioTimeName.set_active(true);
            break;
        case Enums.SortOrder.KIND:
            this._radioKindName.set_active(true);
            break;
        case Enums.SortOrder.SIZE:
            this._radioSizeName.set_active(true);
            break;
        default:
            this._radioName.set_active(true);
            Prefs.setSortOrder(Enums.SortOrder.NAME);
            break;
        }
    }

    doSorts(cleargrids) {
        if (cleargrids) {
            this._fileList.map(f => f.removeFromGrid(false));
        }
        switch (Prefs.getSortOrder()) {
        case Enums.SortOrder.NAME:
            this._sortAllFilesFromGridsByName();
            break;
        case Enums.SortOrder.DESCENDINGNAME:
            this._sortAllFilesFromGridsByName(Enums.SortOrder.DESCENDINGNAME);
            break;
        case Enums.SortOrder.MODIFIEDTIME:
            this._sortAllFilesFromGridsByModifiedTime();
            break;
        case Enums.SortOrder.KIND:
            this._sortAllFilesFromGridsByKind();
            break;
        case Enums.SortOrder.SIZE:
            this._sortAllFilesFromGridsBySize();
            break;
        default:
            this._addFilesToDesktop(this._fileList, Enums.StoredCoordinates.PRESERVE);
            break;
        }
    }
};
