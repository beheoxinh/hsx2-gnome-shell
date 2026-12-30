// "New Folder" on the desktop, as in Nautilus: a name is asked for first, and
// the folder exists only once it has been accepted.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gettext from 'gettext';

const APP = `${GLib.get_current_dir()}/modules/alienware-desktop-enable-gnome@hsx2coder/app`;

imports.searchPath.unshift(APP);
const {checkName, commonPrefix} = imports.newFolderRules;
const {getFileExtensionOffset} = imports.newNames;

const _n = text => Gettext.dgettext('nautilus', text);

function equal(actual, expected, what) {
    const [a, b] = [actual, expected].map(value => JSON.stringify(value));
    if (a !== b)
        throw new Error(`${what}: expected ${b}, got ${a}`);
}

// methods of a class: each from its first line to the first "    }"
function members(file, names, bindings) {
    const source = new TextDecoder().decode(GLib.file_get_contents(`${APP}/${file}`)[1]);
    const found = names.map(name => {
        const match = source.match(new RegExp(`^    (?:async )?${name} ?\\([^\\n]*\\{\\n[\\s\\S]*?^    \\}$`, 'm'));
        if (!match)
            throw new Error(`${name}() not found in ${file}`);
        return match[0];
    });
    return new Function(...Object.keys(bindings), `return {${found.join(',\n')}};`)(...Object.values(bindings));
}

/* A desktop with its real askNewFolder() and doNewFolder(), a folder that only
 * exists in memory, and a dialog that waits to be answered */
function desktop(taken = []) {
    const made = [...taken];
    const log = [];
    const dialogs = [];
    const desktopDir = {
        get_child: name => ({
            query_exists: () => made.includes(name),
            make_directory: () => {
                made.push(name);
                log.push(`make ${name}`);
            },
            set_attributes_from_info: info =>
                log.push(`place ${info.get_attribute_string('metadata::nautilus-drop-position')}`),
            get_uri: () => `file:///desktop/${name}`,
        }),
    };
    const NewFolderDialog = {
        NewFolderDialog: class {
            constructor(options) {
                Object.assign(this, options, {presented: 0});
                dialogs.push(this);
            }

            present() {
                this.presented++;
            }
        },
    };
    const manager = Object.assign(members('desktopManager.js', ['askNewFolder', 'doNewFolder'], {
        Gio, NewFolderDialog, _: text => text, Enums: {POSITION_ATTRIBUTES: []},
        DesktopIconsUtil: {getDesktopDir: () => desktopDir, getFileExtensionOffset},
    }), {
        _clickX: 10,
        _clickY: 20,
        _newFolderDialog: null,
        newFolderURI: null,
        popups: 0,
        showPopup() {
            this.popups++;
        },
        hidePopup() {
            this.popups--;
        },
        unselectAll() {},
        getDesktopUniqueFileName: name => made.includes(name) ? `${name} 1` : name,
    });
    return {manager, dialogs, log, made};
}

export default [
    ['a name is checked as in Nautilus', () => {
        const check = typed => checkName(typed, name => name === 'taken');
        const refused = typed => [check(typed).passed, check(typed).message];
        equal([refused(''), refused('   ')], [[false, ''], [false, '']], 'nothing typed');
        equal([check('  a b  ').name, check('  a b  ').passed, check('a b').message], ['a b', true, ''], 'trimmed');
        equal(refused('a/b'), [false, _n('Folder names cannot contain “/”')], 'slash');
        equal(refused('.'), [false, _n('A folder cannot be called “.”')], 'dot');
        equal(refused(' .. '), [false, _n('A folder cannot be called “..”')], 'two dots');
        equal(refused('.git'), [true, _n('Folders with “.” at the beginning of their name are hidden')], 'hidden');
        equal(check('é'.repeat(127)).passed, true, '254 bytes');
        equal(refused('é'.repeat(128)), [false, _n('Folder name is too long')], '256 bytes');
        equal([refused('taken'), check('taken').duplicate],
            [[false, _n('A folder with that name already exists')], true], 'taken');
    }],
    ['the name suggested for a selection is what its names start with', () => {
        const prefix = (...names) => commonPrefix(names.map(name => ({name, isDirectory: !name.includes('.')})));
        equal(prefix('report-2025.pdf', 'report-2026.pdf'), 'report-202', 'files');
        equal(prefix('Photos 1', 'Photos 2'), 'Photos', 'no space at the end');
        equal(prefix('backup.tar.gz'), 'backup', 'without the extension');
        equal(prefix('abc.txt', 'abd.txt'), '', 'shorter than four');
        equal([prefix('one.txt', 'two.txt'), commonPrefix([])], ['', ''], 'nothing in common');
    }],
    ['no folder exists until a name is accepted', async () => {
        const {manager, dialogs, log} = desktop();
        const result = manager.askNewFolder();
        equal([log, manager.popups, dialogs.length], [[], 1, 1], 'asked, nothing made');
        dialogs[0].onClose(null);
        equal([await result, log, manager.popups], [null, [], 0], 'cancelled');
    }],
    ['the folder goes where the menu was opened', async () => {
        const {manager, dialogs, log} = desktop(['taken']);
        const result = manager.askNewFolder({beforeCreate: () => log.push('before')});
        manager._clickX = 500;
        equal([dialogs[0].exists('taken'), dialogs[0].exists('free')], [true, false], 'asks the disk');
        equal(await manager.askNewFolder(), null, 'one dialog at a time');
        equal([dialogs.length, dialogs[0].presented, manager.popups], [1, 1, 1], 'the first comes forward');
        dialogs[0].onClose('Music');
        equal(await result, 'file:///desktop/Music', 'its URI');
        equal(log, ['before', 'make Music', 'place 10,20'], 'order and place');
        equal([manager.newFolderURI, manager.popups, manager._newFolderDialog],
            ['file:///desktop/Music', 0, null], 'left behind');
    }],
    ['New Folder with a selection moves it only after the name', async () => {
        const moves = [];
        const menu = members('fileItemMenu.js', ['_doNewFolderFromSelection'], {
            NewFolderRules: {commonPrefix},
            DBusUtils: {RemoteFileOperations: {MoveURIsRemote: (uris, folder) => moves.push([uris, folder])}},
        });
        const items = ['trip-01.jpg', 'trip-02.jpg'].map(fileName =>
            ({fileName, isDirectory: false, uri: `file:///desktop/${fileName}`, savedCoordinates: [30, 40]}));
        let asked, answer;
        const removed = [];
        menu._desktopManager = {
            unselectAll: () => removed.push('unselected'),
            getCurrentSelection: () => items,
            updateFileList: () => items.map(item => ({uri: item.uri, removeFromGrid: () => removed.push(item.fileName)})),
            askNewFolder: options => {
                asked = options;
                return new Promise(resolve => (answer = resolve));
            },
        };
        let done = menu._doNewFolderFromSelection(items[1]);
        equal([asked.position, asked.initialName, removed, moves], [[30, 40], 'trip-0', [], []], 'only asked');
        answer(null);
        await done;
        equal([removed, moves], [[], []], 'cancelled');
        done = menu._doNewFolderFromSelection(items[1]);
        asked.beforeCreate();
        answer('file:///desktop/trip');
        await done;
        equal(removed, ['unselected', 'trip-02.jpg'], 'its place is freed, unselected first');
        equal(moves, [[items.map(item => item.uri), 'file:///desktop/trip']], 'moved');
    }],
    ['a removed icon is not restyled', () => {
        const item = members('desktopIconItem.js', ['_setSelectedStatus'], {});
        item._destroyed = true;
        // any widget access would throw: there is none on this object
        item._setSelectedStatus();
    }],
    ['a new folder is selected once its icon is there', () => {
        const item = members('fileItem.js', ['_selectIfNewFolder'], {});
        const calls = [];
        item.setSelected = () => calls.push('select');
        item.uri = 'file:///desktop/Music';
        item._desktopManager = {newFolderURI: 'file:///desktop/other', unselectAll: () => calls.push('unselect all')};
        item._selectIfNewFolder();
        item._desktopManager.newFolderURI = item.uri;
        item._selectIfNewFolder();
        item._selectIfNewFolder();
        equal([calls, item._desktopManager.newFolderURI], [['unselect all', 'select'], null], 'once, and alone');
    }],
];
