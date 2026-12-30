/* DING: Desktop Icons New Generation for GNOME Shell
 *
 * Copyright (C) 2021 Sergio Costas (rastersoft@gmail.com)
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
'use strict';
const DBusUtils = imports.dbusUtils;
const GLib = imports.gi.GLib;
const Gdk = imports.gi.Gdk;
const Gtk = imports.gi.Gtk;
const Gio = imports.gi.Gio;

const TemplatesScriptsManager = imports.templatesScriptsManager;
const DesktopIconsUtil = imports.desktopIconsUtil;
const Prefs = imports.preferences;
const ShowErrorPopup = imports.showErrorPopup;
const SignalManager = imports.signalManager;
const NewNames = imports.newNames;
const NewFolderRules = imports.newFolderRules;

const Gettext = imports.gettext.domain('ding');

const _ = Gettext.gettext;

// "Set as Background…" goes through the portal, as in Nautilus: left out
// where libportal is not installed.
let Xdp = null;
try {
    imports.gi.versions.Xdp = '1.0';
    Xdp = imports.gi.Xdp;
} catch {
    log('libportal is not installed: no "Set as Background" entry');
}

var FileItemMenu = class {
    constructor(desktopManager) {
        this._currentFileItem = null;
        this._menu = null;
        this._menuSignals = new SignalManager.SignalManager();
        this._desktopManager = desktopManager;
        this._decompressibleTypes = [];
        this._askedSupportedTypes = false;
        this._supportedTypesLoaded = false;
        // Avoid D-Bus activating file-roller --service (~50 MB RSS) at every
        // login: query extractable types lazily on the first file context menu,
        // and only refresh on changed-status if we already queried once.
        DBusUtils.GnomeArchiveManager.connect('changed-status', () => {
            if (!this._askedSupportedTypes)
                return;
            this._getExtractionSupportedTypes();
        });
        this._scriptsMonitor = new TemplatesScriptsManager.TemplatesScriptsManager(
            DesktopIconsUtil.getScriptsDir(),
            TemplatesScriptsManager.TemplatesScriptsManagerFlags.ONLY_EXECUTABLE,
            this._onScriptClicked.bind(this));
    }

    _getExtractionSupportedTypes() {
        this._decompressibleTypes = [];
        this._supportedTypesLoaded = false;
        try {
            if (DBusUtils.GnomeArchiveManager.isAvailable) {
                DBusUtils.GnomeArchiveManager.proxy.GetSupportedTypesRemote('extract',
                    (result, error) => {
                        if (error) {
                            console.error(error, "Can't get the extractable types; ensure that File-Roller is installed.\n");
                            return;
                        }
                        for (let key of result.values()) {
                            for (let type of key.values()) {
                                this._decompressibleTypes.push(Object.values(type)[0]);
                            }
                        }
                        this._supportedTypesLoaded = true;
                    }
                );
            }
            this._askedSupportedTypes = true;
        } catch (e) {
            console.error(e, 'Error while getting supported types.');
        }
    }

    // Everything the menu starts tells the user when it fails.
    _report(header, message) {
        this._desktopManager.dbusManager?.doNotify(header, message);
    }

    _run(header, action) {
        try {
            action();
        } catch (e) {
            console.error(e, header);
            this._report(header, e.message);
        }
    }

    _onScriptClicked(menuItemPath) {
        const desktop = DesktopIconsUtil.getDesktopDir();
        const items = (this._desktopManager.getCurrentSelection(false) ?? []).filter(item => !item.isSpecial);
        const list = (name, value) => `${name}=${items.map(item => `${value(item)}\n`).join('')}`;
        const environ = [
            ...DesktopIconsUtil.getFilteredEnviron(),
            list('NAUTILUS_SCRIPT_SELECTED_FILE_PATHS', item => item.file.get_path()),
            list('NAUTILUS_SCRIPT_SELECTED_URIS', item => item.file.get_uri()),
            `NAUTILUS_SCRIPT_CURRENT_URI=${desktop.get_uri()}`,
        ];
        // As Nautilus runs them: inside the folder shown, with the names of
        // the files in it.
        const names = items.map(item => desktop.get_relative_path(item.file) ?? item.file.get_path());
        this._run(_('Could not run the script'), () =>
            DesktopIconsUtil.trySpawn(desktop.get_path(), [menuItemPath, ...names], environ));
    }

    refreshedIcons() {
        if (!this._menu) {
            return;
        }
        this._currentFileItem = this._desktopManager.getFileItemFromURI(this._currentFileItem.uri);
        if (!this._currentFileItem) {
            this._menuSignals.disconnectAllSignals();
            this._menu.destroy();
            this._menu = null;
        }
    }

    _addSeparator() {
        this._menu.add(new Gtk.SeparatorMenuItem());
    }

    _addElementToMenu(label, action = null) {
        let element = new Gtk.MenuItem({label});
        this._menu.add(element);
        if (action) {
            this._menuSignals.connectSignal(element, 'activate', action);
        }
        return element;
    }

    showMenu(fileItem, event, atWidget = false) {
        if (!this._askedSupportedTypes) {
            this._getExtractionSupportedTypes();
        }
        this._currentFileItem = fileItem;

        let selectedItemsNum = this._desktopManager.getNumberOfSelectedItems();

        if (this._menu) {
            this._menuSignals.disconnectAllSignals();
            this._menu.destroy();
        }

        this._menu = DesktopIconsUtil.createDesktopMenu(['fileitemmenu']);

        if (!fileItem.isStackMarker) {
            this._addElementToMenu(
                selectedItemsNum > 1 ? _('Open All...') : _('Open'),
                this._doMultiOpen.bind(this)
            );
        }

        this._menuSignals.connectSignal(this._menu, 'selection-done', () => {
            this._menuSignals.disconnectAllSignals();
            this._menu.destroy();
            this._menu = null;
        }, {after: true});

        let keepStacked = Prefs.desktopSettings.get_boolean('keep-stacked');
        if (keepStacked && !fileItem.stackUnique) {
            if (!fileItem.isSpecial && !fileItem.isDirectory && !fileItem.isValidDesktopFile) {
                let unstackList = Prefs.getUnstackList();
                let typeInList = unstackList.includes(fileItem.attributeContentType);
                this._addElementToMenu(
                    typeInList ? _('Stack This Type') : _('Unstack This Type'),
                    () => {
                        this._desktopManager.onToggleStackUnstackThisTypeClicked(this._currentFileItem.attributeContentType, typeInList, unstackList);
                    }
                );
            }
        }

        // fileExtra == NONE

        if (fileItem.isAllSelectable &&  !fileItem.isStackMarker) {
            let submenu = this._scriptsMonitor.createMenu();
            if (submenu !== null) {
                const openFolder = new Gtk.MenuItem({label: _('Open Scripts Folder')});
                openFolder.connect('activate',
                    () => this._desktopManager.openFolder(DesktopIconsUtil.getScriptsDir()));
                submenu.add(new Gtk.SeparatorMenuItem());
                submenu.add(openFolder);
                submenu.show_all();
                this._addElementToMenu(_('Scripts')).set_submenu(submenu);
                this._addSeparator();
            }

            this._addElementToMenu(
                selectedItemsNum > 1 ? _('Open All With Other Application...') : _('Open With Other Application'),
                this._doOpenWith.bind(this)
            ).set_sensitive(selectedItemsNum > 0);

            if (DBusUtils.discreteGpuAvailable && fileItem.trustedDesktopFile && (selectedItemsNum == 1)) {
                this._addElementToMenu(
                    _('Launch using Dedicated Graphics Card'),
                    () => {
                        this._currentFileItem.doDiscreteGpu();
                    }
                );
            }

            this._addSeparator();

            if (fileItem.attributeCanExecute && !fileItem.isDirectory && !fileItem.isValidDesktopFile && fileItem.execLine && Gio.content_type_can_be_executable(fileItem.attributeContentType)) {
                const program = fileItem.execLine;
                // In a terminal, in its own folder, as in Nautilus.
                this._addElementToMenu(_('Run as a program'), () => {
                    DesktopIconsUtil.launchTerminal(GLib.path_get_dirname(program), [program]);
                });
                this._addSeparator();
            }

            let allowCutCopyTrash = this._desktopManager.checkIfSpecialFilesAreSelected();
            this._addElementToMenu(
                _('Cut'),
                () => {
                    this._desktopManager.doCut();
                }
            ).set_sensitive(!allowCutCopyTrash);

            this._addElementToMenu(
                _('Copy'),
                () => {
                    this._desktopManager.doCopy();
                }
            ).set_sensitive(!allowCutCopyTrash);

            if (fileItem.isDirectory && !fileItem.isSpecial && selectedItemsNum === 1)
                this._addPasteIntoFolder();

            this._addElementToMenu(_('Move to…'), () => this._doTransferTo(true))
                .set_sensitive(!allowCutCopyTrash);
            this._addElementToMenu(_('Copy to…'), () => this._doTransferTo(false))
                .set_sensitive(!allowCutCopyTrash);

            if (fileItem.canRename && (selectedItemsNum == 1)) {
                this._addElementToMenu(
                    _('Rename…'),
                    () => {
                        this._desktopManager.doRename(this._currentFileItem);
                    }
                );
            }

            if (!allowCutCopyTrash && Prefs.nautilusSettings.get_boolean('show-create-link')) {
                this._addElementToMenu(_('Create Link'), () =>
                    this._desktopManager.createLinks(this._desktopManager.getCurrentSelection(true)));
            }

            this._addSeparator();

            this._addElementToMenu(
                _('Move to Trash'),
                () => {
                    this._desktopManager.doTrash();
                }
            ).set_sensitive(!allowCutCopyTrash);

            if (Prefs.nautilusSettings.get_boolean('show-delete-permanently')) {
                this._addElementToMenu(
                    _('Delete permanently'),
                    () => {
                        this._desktopManager.doDeletePermanently();
                    }
                ).set_sensitive(!allowCutCopyTrash);
            }

            if (fileItem.isValidDesktopFile && !this._desktopManager.writableByOthers && !fileItem.writableByOthers && (selectedItemsNum == 1)) {
                this._addSeparator();
                this._addElementToMenu(
                    fileItem.trustedDesktopFile ? _("Don't Allow Launching") : _('Allow Launching'),
                    () => {
                        this._currentFileItem.onAllowDisallowLaunchingClicked();
                    }
                );
            }
        }

        // fileExtra == TRASH

        if (fileItem.isTrash) {
            this._addSeparator();
            this._addElementToMenu(
                _('Empty Trash'),
                () => {
                    this._desktopManager.doEmptyTrash();
                }
            );
        }

        // fileExtra == EXTERNAL_DRIVE

        if (fileItem.isDrive) {
            this._addSeparator();
            if (fileItem.canEject) {
                this._addElementToMenu(
                    _('Eject'),
                    () => {
                        this._currentFileItem.eject();
                    }
                );
            }
            if (fileItem.canUnmount) {
                this._addElementToMenu(
                    _('Unmount'),
                    () => {
                        this._currentFileItem.unmount();
                    }
                );
            }
        }

        if (fileItem.isAllSelectable && !this._desktopManager.checkIfSpecialFilesAreSelected() && (selectedItemsNum >= 1)) {
            this._addSeparator();
            let addedExtractHere = false;
            if (this._getExtractableAutoAr()) {
                addedExtractHere = true;
                this._addElementToMenu(
                    _('Extract Here'),
                    () => this._desktopManager.getCurrentSelection(false).forEach(f =>
                        this._desktopManager.autoAr.extractFile(f.fileName)));
            }
            if (selectedItemsNum == 1 && this._getExtractable()) {
                if (!addedExtractHere) {
                    this._addElementToMenu(
                        _('Extract Here'),
                        () => {
                            this._extractFileFromSelection(true);
                        }
                    );
                }
                this._addElementToMenu(
                    _('Extract To...'),
                    () => {
                        this._extractFileFromSelection(false);
                    }
                );
            }

            if (!fileItem.isDirectory) {
                this._addElementToMenu(
                    _('Send to...'),
                    this._mailFilesFromSelection.bind(this)
                );
            }

            if (this._desktopManager.getCurrentSelection().every(f => f.isDirectory)) {
                this._addElementToMenu(
                    Gettext.ngettext(
                        'Compress {0} folder', 'Compress {0} folders', selectedItemsNum).replace(
                        '{0}', selectedItemsNum),
                    () => this._doCompressFilesFromSelection()
                );
            } else {
                this._addElementToMenu(
                    Gettext.ngettext(
                        'Compress {0} file', 'Compress {0} files', selectedItemsNum).replace(
                        '{0}', selectedItemsNum),
                    () => this._doCompressFilesFromSelection()
                );
            }


            this._addElementToMenu(
                Gettext.ngettext('New Folder with {0} item', 'New Folder with {0} items', selectedItemsNum).replace('{0}', selectedItemsNum),
                () => {
                    this._doNewFolderFromSelection(this._currentFileItem);
                }
            );

            this._addSeparator();

            // These entries share their GSettings keys with the Nautilus
            // snapshot (nautilus/*.py): one switch drives both places.
            // only a regular file: reading a pipe or a device would never end
            if (selectedItemsNum === 1 && fileItem.isRegularFile &&
                Prefs.desktopSettings.get_boolean('context-copy-content')) {
                this._addElementToMenu(
                    _('Copy file content'),
                    this._doCopyContent.bind(this)
                );
            }

            if (selectedItemsNum === 1 && Prefs.desktopSettings.get_boolean('context-copy-path')) {
                this._addElementToMenu(
                    fileItem.isDirectory ? _('Copy folder path') : _('Copy file path'),
                    this._doCopyPath.bind(this)
                );
            }

            if (Prefs.desktopSettings.get_boolean('context-duplicate')) {
                let hasFile = false;
                let hasFolder = false;
                for (let item of this._desktopManager.getCurrentSelection(false)) {
                    if (item.isDirectory)
                        hasFolder = true;
                    else
                        hasFile = true;
                }
                let dupLabel;
                if (selectedItemsNum === 1)
                    dupLabel = hasFolder ? _('Duplicate folder') : _('Duplicate file');
                else if (hasFile && hasFolder)
                    dupLabel = _('Duplicate {0} items').replace('{0}', selectedItemsNum);
                else if (hasFolder)
                    dupLabel = _('Duplicate {0} folders').replace('{0}', selectedItemsNum);
                else
                    dupLabel = _('Duplicate {0} files').replace('{0}', selectedItemsNum);
                this._addElementToMenu(
                    dupLabel,
                    this._doDuplicate.bind(this)
                );
            }

            // Hidden when the command is empty or does not parse, like in Nautilus.
            if (Prefs.desktopSettings.get_boolean('open-with-enabled') && this._openWithArgv()) {
                let owLabel = Prefs.desktopSettings.get_string('open-with-label') || 'IDE';
                let owDisplay = selectedItemsNum === 1
                    ? `Open with ${owLabel}`
                    : `Open ${selectedItemsNum} items with ${owLabel}`;
                this._addElementToMenu(
                    owDisplay,
                    this._doOpenWithCommand.bind(this)
                );
            }

            // One item inside a git repository (rule in gitUiTarget, same as Nautilus).
            if (selectedItemsNum === 1) {
                const selected = this._desktopManager.getCurrentSelection(false)[0];
                const gitUi = DesktopIconsUtil.gitUiTarget(selected?.file?.get_path() ?? null);
                if (gitUi) {
                    this._addElementToMenu(
                        DesktopIconsUtil.gitUiLabel(),
                        () => DesktopIconsUtil.openInGitUi(gitUi)
                    );
                }
            }

            this._addSeparator();
        }

        if (Xdp && selectedItemsNum === 1 && fileItem.isRegularFile &&
            fileItem.attributeContentType?.startsWith('image/')) {
            this._addElementToMenu(_('Set as Background…'), () => this._doSetAsBackground());
            this._addSeparator();
        }

        if (!fileItem.isStackMarker) {
            this._addElementToMenu(
                selectedItemsNum > 1 ? _('Common Properties') : _('Properties'),
                this._onPropertiesClicked.bind(this)
            );

            this._addSeparator();
        }

        if (fileItem.isDirectory && (fileItem.path != null) && (selectedItemsNum == 1)) {
            this._addElementToMenu(
                _('Open in Console'),
                () => {
                    DesktopIconsUtil.launchTerminal(this._currentFileItem.path, null);
                }
            );
        }

        if (!fileItem.isStackMarker) {
            this._addElementToMenu(
                selectedItemsNum > 1 ? _('Show All in Files') : _('Show in Files'),
                this._onShowInFilesClicked.bind(this)
            );
        }

        this._menu.show_all();
        if (atWidget) {
            this._menu.popup_at_widget(fileItem.container, Gdk.Gravity.CENTER, Gdk.Gravity.NORTH_WEST, event);
        } else {
            this._menu.popup_at_pointer(event);
        }
    }

    _onPropertiesClicked() {
        let propertiesFileList = this._desktopManager.getCurrentSelection(true);
        const timestamp = Gtk.get_current_event_time();
        DBusUtils.RemoteFileOperations.ShowItemPropertiesRemote(propertiesFileList, timestamp);
    }

    _onShowInFilesClicked() {
        let showInFilesList = this._desktopManager.getCurrentSelection(true);
        if (this._desktopManager.useNemo) {
            try {
                for (let element of showInFilesList) {
                    DesktopIconsUtil.trySpawn(GLib.get_home_dir(), ['nemo', element], DesktopIconsUtil.getFilteredEnviron());
                }
                return;
            } catch (err) {
                console.error(err, 'Error trying to launch Nemo.');
            }
        }
        const timestamp = Gtk.get_current_event_time();
        DBusUtils.RemoteFileOperations.ShowItemsRemote(showInFilesList, timestamp);
    }

    _doMultiOpen() {
        for (let fileItem of this._desktopManager.getCurrentSelection(false)) {
            fileItem.unsetSelected();
            fileItem.doOpen();
        }
    }

    _doOpenWith() {
        const items = this._desktopManager.getCurrentSelection(false);
        if (!items)
            return;
        // the type read from the file, not one guessed from its name
        const [first] = items;
        const type = first.isDirectory ? 'inode/directory'
            : first.attributeContentType || Gio.content_type_guess(first.fileName, null)[0];
        this.openWith(items.map(item => item.file), type, this._currentFileItem.container.get_toplevel());
    }

    openWith(files, contentType, parent) {
        const context = Gdk.Display.get_default().get_app_launch_context();
        context.set_timestamp(Gtk.get_current_event_time());
        let chooser = Gtk.AppChooserDialog.new_for_content_type(
            parent,
            Gtk.DialogFlags.MODAL | Gtk.DialogFlags.USE_HEADER_BAR,
            contentType);
        chooser.show_all();
        chooser.connect('close', () => {
            chooser.response(Gtk.ResponseType.CANCEL);
        });
        chooser.connect('response', (actor, response) => {
            const appInfo = response === Gtk.ResponseType.OK ? chooser.get_app_info() : null;
            if (appInfo)
                this._run(_('Could not open'), () => appInfo.launch(files, context));
            chooser.destroy();
            chooser = null;
        });
    }

    _chooseFolder(title, callback) {
        const dialog = new Gtk.FileChooserDialog({
            title,
            modal: true,
            transientFor: this._currentFileItem.container.get_toplevel(),
        });
        dialog.set_action(Gtk.FileChooserAction.SELECT_FOLDER);
        dialog.set_create_folders(true);
        dialog.set_current_folder_uri(DesktopIconsUtil.getDesktopDir().get_uri());
        dialog.add_button(_('Cancel'), Gtk.ResponseType.CANCEL);
        dialog.add_button(_('Select'), Gtk.ResponseType.ACCEPT);
        DesktopIconsUtil.windowHidePagerTaskbarModal(dialog, true);
        dialog.show_all();
        dialog.connect('close', () => {
            dialog.response(Gtk.ResponseType.CANCEL);
        });
        dialog.connect('response', (actor, response) => {
            if (response === Gtk.ResponseType.ACCEPT)
                callback(dialog.get_uri());
            dialog.destroy();
        });
    }

    // "Move to…" and "Copy to…"
    _doTransferTo(isMove) {
        const uris = this._desktopManager.getCurrentSelection(true);
        this._chooseFolder(isMove ? _('Move to…') : _('Copy to…'), folder => {
            if (folder)
                this._desktopManager.transferFiles(uris, Gio.File.new_for_uri(folder), isMove);
        });
    }

    _addPasteIntoFolder() {
        const element = this._addElementToMenu(_('Paste Into Folder'),
            () => this._desktopManager.pasteInto(this._currentFileItem.file));
        element.set_sensitive(false);
        const menu = this._menu;
        this._desktopManager.withClipboardFiles(hasFiles => {
            // the clipboard answers later: the menu may be gone by then
            if (this._menu === menu)
                element.set_sensitive(hasFiles);
        });
    }

    _doSetAsBackground() {
        const [item] = this._desktopManager.getCurrentSelection(false);
        const header = _('Could not set the background');
        this._run(header, () => {
            this._portal ??= new Xdp.Portal();
            // the portal shows the preview and asks before changing anything
            this._portal.set_wallpaper(null, item.file.get_uri(),
                Xdp.WallpaperFlags.BACKGROUND | Xdp.WallpaperFlags.PREVIEW, null, (portal, result) => {
                    try {
                        portal.set_wallpaper_finish(result);
                    } catch (e) {
                        if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                            this._report(header, e.message);
                    }
                });
        });
    }

    _extractFileFromSelection(extractHere) {
        let extractFileItemURI;
        let extractFolderName;
        let position;
        const header = _('No Extraction Folder');
        const text = _('Unable to extract File, extraction Folder Does not Exist');

        for (let fileItem of this._desktopManager.getCurrentSelection(false)) {
            extractFileItemURI = fileItem.file.get_uri();
            extractFolderName = fileItem.fileName;
            position = fileItem.getCoordinates().slice(0, 2);
            fileItem.unsetSelected();
        }

        if (extractHere) {
            extractFolderName = DesktopIconsUtil.getFileExtensionOffset(extractFolderName).basename;
            const targetURI = this._desktopManager.doNewFolder(position, extractFolderName);
            if (targetURI) {
                DBusUtils.RemoteFileOperations.ExtractRemote(extractFileItemURI, targetURI, true);
            } else {
                this._report(header, text);
            }
            return;
        }

        this._chooseFolder(_('Select Extract Destination'), folder => {
            if (folder) {
                DBusUtils.RemoteFileOperations.ExtractRemote(extractFileItemURI, folder, true);
            } else {
                this._report(header, text);
            }
        });
    }

    _getExtractableAutoAr() {
        let fileList = this._desktopManager.getCurrentSelection(false);
        if (DBusUtils.GnomeArchiveManager.isAvailable && (fileList.length == 1)) {
            return false;
        }
        for (let item of fileList) {
            if (!this._desktopManager.autoAr.fileIsCompressed(item.fileName)) {
                return false;
            }
        }
        return true;
    }

    _getExtractable() {
        for (let item of this._desktopManager.getCurrentSelection(false)) {
            if (!this._supportedTypesLoaded)
                return this._desktopManager.autoAr.fileIsCompressed(item.fileName);
            return this._decompressibleTypes.includes(item.attributeContentType);
        }
        return false;
    }

    _mailFilesFromSelection() {
        if (this._desktopManager.checkIfDirectoryIsSelected()) {
            let WindowError = new ShowErrorPopup.ShowErrorPopup(_('Can not email a Directory'),
                _('Selection includes a Directory, compress the directory to a file first.'),
                false);
            WindowError.run();
            return;
        }
        let xdgEmailCommand = [];
        xdgEmailCommand.push('xdg-email');
        for (let fileItem of this._desktopManager.getCurrentSelection(false)) {
            fileItem.unsetSelected();
            xdgEmailCommand.push('--attach');
            xdgEmailCommand.push(fileItem.file.get_path());
        }
        this._run(_('Could not send the files'), () => DesktopIconsUtil.trySpawn(null, xdgEmailCommand));
    }

    _doCompressFilesFromSelection() {
        let desktopFolder = DesktopIconsUtil.getDesktopDir();
        if (desktopFolder) {
            if (DBusUtils.GnomeArchiveManager.isAvailable) {
                const toCompress = this._desktopManager.getCurrentSelection(true);
                DBusUtils.RemoteFileOperations.CompressRemote(toCompress, desktopFolder.get_uri(), true);
            } else {
                const toCompress = this._desktopManager.getCurrentSelection(false);
                this._desktopManager.autoAr.compressFileItems(toCompress,
                    desktopFolder.get_path(),
                    this._currentFileItem.container.get_toplevel());
            }
        }
        this._desktopManager.unselectAll();
    }

    async _doNewFolderFromSelection(clickedItem) {
        if (!clickedItem) {
            return;
        }
        const desktop = this._desktopManager;
        const selection = desktop.getCurrentSelection(false);
        if (!selection)
            return;
        // read now: the desktop may be redrawn while the dialog is up
        const uris = selection.map(item => item.uri);
        const {uri, savedCoordinates} = clickedItem;
        const newFolder = await desktop.askNewFolder({
            position: savedCoordinates,
            initialName: NewFolderRules.commonPrefix(
                selection.map(item => ({name: item.fileName, isDirectory: item.isDirectory}))),
            // the folder takes the place of the icon the menu was opened on;
            // unselect first, a removed icon must not be restyled later
            beforeCreate: () => {
                desktop.unselectAll();
                desktop.updateFileList().find(item => item.uri === uri)?.removeFromGrid(true);
            },
        });
        if (newFolder) {
            DBusUtils.RemoteFileOperations.MoveURIsRemote(uris, newFolder);
        }
    }

    // Same tools as nautilus/copy_*.py, fed without a shell in between.
    _clipboardArgv() {
        return GLib.getenv('XDG_SESSION_TYPE') === 'wayland' || GLib.getenv('WAYLAND_DISPLAY')
            ? ['wl-copy'] : ['xclip', '-selection', 'clipboard'];
    }

    _doCopyContent() {
        const [item, ...others] = this._desktopManager.getCurrentSelection(false) ?? [];
        if (!item?.isRegularFile || others.length)
            return;
        this._run(_('Could not copy'), () => {
            // Same 50 MB cap as the Nautilus entry: a huge file would freeze the clipboard.
            const info = item.file.query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null);
            if (info.get_size() > 50 * 1024 * 1024)
                return;
            const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
            launcher.set_stdin_file_path(item.file.get_path());
            launcher.spawnv(this._clipboardArgv());
        });
    }

    _doCopyPath() {
        const [item, ...others] = this._desktopManager.getCurrentSelection(false) ?? [];
        if (!item || others.length)
            return;
        this._feed(_('Could not copy'), this._clipboardArgv(), item.file.get_path());
    }

    // Runs argv with `input` on its standard input, and reports its failure.
    _feed(header, argv, input) {
        this._run(header, () => {
            // No stderr pipe along with an input: wl-copy leaves a process
            // behind to serve the clipboard, which would keep that pipe open.
            const flags = input === null ? Gio.SubprocessFlags.STDERR_PIPE : Gio.SubprocessFlags.STDIN_PIPE;
            Gio.Subprocess.new(argv, flags).communicate_utf8_async(input, null, (process, result) => {
                try {
                    const [, , stderr] = process.communicate_utf8_finish(result);
                    if (!process.get_successful())
                        this._report(header, stderr?.trim() || argv[0]);
                } catch (e) {
                    console.error(e, header);
                }
            });
        });
    }

    _doDuplicate() {
        const items = this._desktopManager.getCurrentSelection(false);
        if (!items?.length)
            return;
        // cp runs asynchronously: names promised to earlier items of this
        // batch may not exist yet, so track them (a.txt + "a (Duplicate).txt").
        const taken = new Set();
        for (const item of items) {
            const source = item.file.get_path();
            const destination = NewNames.freePath(GLib.path_get_dirname(source),
                NewNames.duplicateName(GLib.path_get_basename(source), item.isDirectory), taken);
            // Same command as the Nautilus entry: -a keeps symlinks, modes
            // and times; reflink is free on btrfs/xfs.
            this._feed(_('Could not duplicate'),
                ['cp', '-a', '--reflink=auto', '--no-target-directory', '--', source, destination], null);
        }
        // Deselect all after duplication to avoid confusion
        this._desktopManager.unselectAll();
    }

    // argv of open-with-command, parsed like the Nautilus entry (so
    // "code --new-window" works in both), or null when empty/invalid.
    _openWithArgv() {
        const cmd = Prefs.desktopSettings.get_string('open-with-command').trim();
        if (!cmd)
            return null;
        try {
            const [ok, argv] = GLib.shell_parse_argv(cmd);
            return ok && argv.length ? argv : null;
        } catch (e) {
            return null;
        }
    }

    _doOpenWithCommand() {
        let fileItems = this._desktopManager.getCurrentSelection(false);
        const args = this._openWithArgv();
        if (!args)
            return;
        for (let target of fileItems) {
            let filePath = target.file.get_path();
            if (filePath) {
                this._run(_('Could not open'), () =>
                    DesktopIconsUtil.trySpawn(GLib.path_get_dirname(filePath), [...args, filePath]));
            }
        }
    }
};
