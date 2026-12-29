// E2E for the desktop context menu (app/fileItemMenu.js) with the real DING
// app modules, Gtk3, in-memory GSettings and fake wl-copy/editor.
// gjs desktop-menu.js <appDir>   (env: E2E_OUT, E2E_TREE, E2E_FAKEBIN)
imports.gi.versions.Gtk = '3.0';
imports.gi.versions.Gdk = '3.0';
const {Gtk, GLib, Gio} = imports.gi;

const appDir = ARGV[0];
const OUT = GLib.getenv('E2E_OUT');
const TREE = GLib.getenv('E2E_TREE');
const BIN = GLib.getenv('E2E_FAKEBIN');
imports.searchPath.unshift(appDir);
Gtk.init(null);

const Prefs = imports.preferences;
Prefs.init(appDir);
const DBusUtils = imports.dbusUtils;
DBusUtils.GnomeArchiveManager = {
    connect() {},
    isAvailable: true,
    proxy: {GetSupportedTypesRemote: (_what, cb) => cb([[]], null)},
};
DBusUtils.discreteGpuAvailable = false;
Gtk.Menu.prototype.popup_at_pointer = function () {};
Gtk.Menu.prototype.popup_at_widget = function () {};
const FileItemMenu = imports.fileItemMenu;
const DesktopIconsUtil = imports.desktopIconsUtil;

// The promise wrappers ding.js installs, as the copy code expects them.
const PromiseUtils = imports.promiseUtils;
for (const method of ['close_async', 'next_files_async'])
    PromiseUtils._promisify({keepOriginal: true}, Gio.FileEnumerator.prototype, method);
for (const method of ['delete_async', 'enumerate_children_async', 'make_directory_async',
    'query_info_async', 'set_attributes_async'])
    PromiseUtils._promisify({keepOriginal: true}, Gio._LocalFilePrototype, method);

const results = [];
const rec = (name, ok, detail = '') => results.push({name, ok: !!ok, detail: JSON.stringify(detail)});
const S = Prefs.desktopSettings;
const T = p => GLib.build_filenamev([TREE, p]);

function item(rel) {
    const path = T(rel);
    const isDir = GLib.file_test(path, GLib.FileTest.IS_DIR);
    return {
        isStackMarker: false, isAllSelectable: true, isDirectory: isDir, isSpecial: false,
        file: Gio.File.new_for_path(path), path, uri: Gio.File.new_for_path(path).get_uri(),
        fileName: GLib.path_get_basename(path), canRename: true, attributeContentType: 'text/plain',
        isValidDesktopFile: false, isTrash: false, isDrive: false,
        isRegularFile: GLib.file_test(path, GLib.FileTest.IS_REGULAR),
        attributeCanExecute: path.endsWith('.sh'), execLine: path.endsWith('.sh') ? path : null,
        ...path.endsWith('.sh') ? {attributeContentType: 'application/x-shellscript'} : {},
        ...path.endsWith('.png') ? {attributeContentType: 'image/png'} : {},
        container: {get_toplevel: () => null},
    };
}

let selection = [];
let clipboardHasFiles = false;
const dmCalls = [];
const dm = {
    getNumberOfSelectedItems: () => selection.length,
    getCurrentSelection: getUri => getUri ? selection.map(i => i.uri) : selection,
    withClipboardFiles: callback => callback(clipboardHasFiles),
    pasteInto: folder => dmCalls.push(['pasteInto', folder.get_path()]),
    transferFiles: (uris, folder, isMove) => dmCalls.push(['transfer', uris, folder.get_path(), isMove]),
    createLinks: uris => dmCalls.push(['links', uris]),
    openFolder: folder => dmCalls.push(['openFolder', folder.get_path()]),
    checkIfSpecialFilesAreSelected: () => false,
    unselectAll() {},
    autoAr: {fileIsCompressed: () => false},
    writableByOthers: false,
};
const menu = new FileItemMenu.FileItemMenu(dm);

function open(...rels) {
    selection = rels.map(item);
    menu.showMenu(selection[0], null);
    return menu._menu.get_children()
        .filter(c => !(c instanceof Gtk.SeparatorMenuItem))
        .map(c => [c.get_label(), c]);
}
const labels = (...rels) => open(...rels).map(([l]) => l);
const activate = (label, ...rels) => {
    const hit = open(...rels).find(([l]) => l === label);
    if (!hit)
        throw new Error(`no menu item "${label}"`);
    hit[1].activate();
};
const clips = () => {
    const names = [];
    const en = Gio.File.new_for_path(OUT).enumerate_children('standard::name', 0, null);
    let i;
    while ((i = en.next_file(null)))
        if (i.get_name().startsWith('clip-'))
            names.push(i.get_name());
    return names.sort();
};
const read = p => {
    try {
        return new TextDecoder().decode(GLib.file_get_contents(p)[1]);
    } catch {
        return null;
    }
};
const lastClip = () => {
    const c = clips();
    return c.length ? read(`${OUT}/${c[c.length - 1]}`) : null;
};
const exists = p => GLib.file_test(T(p), GLib.FileTest.EXISTS);

const steps = function* () {
    S.set_string('open-with-label', 'FakeIDE');
    S.set_string('open-with-command', `${BIN}/fake-editor --flag 'two words'`);

    let l = labels('a.txt');
    rec('file: all 4 shared entries', ['Copy file content', 'Copy file path', 'Duplicate file', 'Open with FakeIDE']
        .every(x => l.includes(x)), l);
    l = labels('dir');
    rec('folder: no content entry, folder path, duplicate folder',
        !l.includes('Copy file content') && l.includes('Copy folder path') && l.includes('Duplicate folder'), l);
    l = labels('a.txt', 'dir');
    rec('mixed 2: duplicate items + open 2 items, no single-item entries',
        l.includes('Duplicate 2 items') && l.includes('Open 2 items with FakeIDE') &&
        !l.includes('Copy file path') && !l.includes('Copy file content'), l);
    rec('2 files label', labels('a.txt', 'b.txt').includes('Duplicate 2 files'));
    rec('2 folders label', labels('dir', 'dir2').includes('Duplicate 2 folders'));

    for (const [key, label] of [['context-copy-content', 'Copy file content'], ['context-copy-path', 'Copy file path'],
        ['context-duplicate', 'Duplicate file'], ['open-with-enabled', 'Open with FakeIDE']]) {
        S.set_boolean(key, false);
        const off = labels('a.txt').includes(label);
        S.set_boolean(key, true);
        const on = labels('a.txt').includes(label);
        rec(`toggle ${key}`, !off && on, {off, on});
    }

    S.set_string('open-with-command', '  ');
    rec('open-with hidden with empty command', !labels('a.txt').some(x => x.startsWith('Open with')));
    S.set_string('open-with-command', "broken 'quote");
    rec('open-with hidden with unparsable command', !labels('a.txt').some(x => x.startsWith('Open with')));
    S.set_string('open-with-command', `${BIN}/fake-editor --flag 'two words'`);
    S.set_string('open-with-label', '');
    rec('empty label falls back to IDE', labels('a.txt').includes('Open with IDE'));
    S.set_string('open-with-label', 'FakeIDE');

    let n = clips().length;
    activate('Copy file content', 'a.txt');
    yield 800;
    rec('copy content -> clipboard bytes', clips().length === n + 1 && lastClip() === 'hello\nworld ✓\n', lastClip());
    n = clips().length;
    activate('Copy file content', 'big.bin');
    yield 800;
    rec('copy content skips > 50 MB', clips().length === n);
    activate('Copy file path', "we ird 'name\".txt");
    yield 800;
    rec('copy path odd name exact', lastClip() === T("we ird 'name\".txt"), lastClip());
    activate('Copy folder path', 'dir');
    yield 800;
    rec('copy folder path', lastClip() === T('dir'), lastClip());

    activate('Duplicate 2 items', 'arc.tar.gz', 'dir');
    yield 1000;
    rec('duplicate double extension + folder', exists('arc (Duplicate).tar.gz') && exists('dir (Duplicate)/inner.txt'));
    activate('Duplicate 2 files', 'arc.tar.gz', 'arc (Duplicate).tar.gz');
    yield 1000;
    rec('duplicate batch never reuses a name', exists('arc (Duplicate 2).tar.gz') && exists('arc (Duplicate 3).tar.gz'));

    activate('Open 2 items with FakeIDE', 'a.txt', 'dir');
    yield 1000;
    const calls = (read(`${OUT}/openwith.log`) ?? '').trim().split('\n').sort();
    const want = [`--flag|two words|${T('a.txt')}|cwd=${TREE}`, `--flag|two words|${T('dir')}|cwd=${TREE}`].sort();
    rec('open-with argv + cwd per item', JSON.stringify(calls) === JSON.stringify(want), calls);

    // ---- Open with Hsx2Git (rule shared with nautilus/git_ui.py and hsx2devtools --git) ----
    const GIT = 'Open with Hsx2Git';
    rec('git-ui default command is hsx2devtools --git', S.get_string('git-ui-command') === 'hsx2devtools --git');
    S.set_string('git-ui-command', `${BIN}/fake-gitui --git`);
    for (const rel of ['repo', 'repo/sub', 'repo/sub/s.txt', 'wt', 'link-to-s.txt', 'link-to-repo'])
        rec(`git-ui shown: ${rel}`, labels(rel).includes(GIT), labels(rel));
    for (const rel of ['a.txt', 'dir', 'loop1'])
        rec(`git-ui hidden outside a repo: ${rel}`, !labels(rel).includes(GIT), labels(rel));
    rec('git-ui hidden for 2 items', !labels('repo', 'repo/sub/s.txt').includes(GIT));
    rec('findGitRoot resolves links to the real root',
        imports.gitPaths.findGitRoot(T('link-to-repo')) === T('repo') &&
        imports.gitPaths.findGitRoot(T('link-to-s.txt')) === T('repo'),
        [imports.gitPaths.findGitRoot(T('link-to-repo')), imports.gitPaths.findGitRoot(T('link-to-s.txt'))]);
    rec('findGitRoot: missing path, link loop -> null',
        imports.gitPaths.findGitRoot(T('nope/x')) === null && imports.gitPaths.findGitRoot(T('loop1')) === null);

    S.set_boolean('context-git-ui', false);
    const gOff = labels('repo').includes(GIT);
    S.set_boolean('context-git-ui', true);
    rec('toggle context-git-ui', !gOff && labels('repo').includes(GIT), gOff);
    for (const [why, cmd] of [['empty', '  '], ['unparsable', "broken 'quote"], ['not in PATH', 'no-such-git-ui-xyz --git']]) {
        S.set_string('git-ui-command', cmd);
        rec(`git-ui hidden: command ${why}`, !labels('repo').includes(GIT));
    }
    S.set_string('git-ui-command', `${BIN}/fake-gitui --git`);

    rec('git-ui default label is Hsx2Git', S.get_string('git-ui-label') === 'Hsx2Git', S.get_string('git-ui-label'));
    S.set_string('git-ui-label', 'MyGit');
    const gCustom = labels('repo');
    const gBgCustom = DesktopIconsUtil.gitUiLabel();
    S.set_string('git-ui-label', '  ');
    const gBlank = labels('repo');
    S.set_string('git-ui-label', 'Hsx2Git');
    rec('git-ui label: custom text in both menus, blank falls back to Hsx2Git',
        gCustom.includes('Open with MyGit') && !gCustom.includes(GIT) &&
        gBgCustom === 'Open with MyGit' && gBlank.includes(GIT), [gCustom, gBgCustom, gBlank]);

    // Desktop empty-space menu: the real DesktopManager item + sync method.
    const DM = imports.desktopManager.DesktopManager.prototype;
    const bg = {_gitUiTarget: null, _openGitUiMenuItem: DM._createIconMenuItem(GIT, 'folder-open-symbolic')};
    const bgState = (dirRel, label) => {
        S.set_string('git-ui-label', label);
        bg._desktopDir = Gio.File.new_for_path(T(dirRel));
        DM._syncGitUiMenuItem.call(bg);
        return [bg._openGitUiMenuItem.get_visible(), bg._openGitUiMenuItem._iconMenuLabel.label, bg._gitUiTarget?.root ?? null];
    };
    const bgRepo = bgState('repo/sub', 'MyGit');
    const bgDefault = bgState('repo/sub', 'Hsx2Git');
    const bgOut = bgState('dir', 'Hsx2Git');
    rec('desktop empty-space entry: shown in a repo with the label, hidden outside',
        JSON.stringify([bgRepo, bgDefault, bgOut]) === JSON.stringify(
            [[true, 'Open with MyGit', T('repo')], [true, GIT, T('repo')], [false, GIT, null]]),
        [bgRepo, bgDefault, bgOut]);

    // DING's private Wayland socket must not reach the launched client.
    GLib.setenv('WAYLAND_SOCKET', '99', true);
    activate(GIT, 'repo/sub/s.txt');
    yield 800;
    activate(GIT, 'link-to-s.txt');
    yield 800;
    GLib.unsetenv('WAYLAND_SOCKET');
    const gcalls = (read(`${OUT}/gitui.log`) ?? '').trim().split('\n');
    const gwant = `--git|${T('repo')}|cwd=${T('repo')}|ws=`;
    rec('git-ui runs command + repo root, from the root, without WAYLAND_SOCKET',
        gcalls.length === 2 && gcalls.every(c => c === gwant), gcalls);

    // ---- keys Nautilus lists in its shortcuts window ----
    const shown = [];
    const DBus = imports.dbusUtils;
    const realOps = DBus.RemoteFileOperations;
    DBus.RemoteFileOperations = {ShowItemPropertiesRemote: uris => shown.push(uris)};
    const icon = (name, sel, all = true) => ({
        name, isSelected: sel, isKeyboardSelected: false, isAllSelectable: all,
        setSelected() { this.isSelected = true; }, unsetSelected() { this.isSelected = false; },
    });
    const keys = {
        _popupCounter: 0, _desktopDir: Gio.File.new_for_path(TREE), picked: null, opened: 0, refreshed: 0,
        _fileList: [icon('a', true), icon('b', false), icon('trash', false, false)],
        getCurrentSelection: getUri => keys.picked && (getUri ? keys.picked.map(n => `file:///${n}`) : keys.picked),
        _invertSelection: DM._invertSelection,
        fileItemMenu: {_doMultiOpen: () => keys.opened++},
        _gitStatus: {refresh: () => keys.refreshed++},
        _updateDesktop: () => Promise.resolve(),
    };
    const press = (keyval, ...mods) => DM.onKeyPress.call(keys, null, {
        get_keyval: () => [true, keyval], get_time: () => 0,
        get_state: () => [true, mods.reduce((a, m) => a | m, 0)],
    }, null);
    const {Gdk} = imports.gi;
    const CTRL = Gdk.ModifierType.CONTROL_MASK, SHIFT = Gdk.ModifierType.SHIFT_MASK;
    press(Gdk.KEY_i, CTRL);
    keys.picked = ['a', 'b'];
    press(Gdk.KEY_i, CTRL);
    rec('Ctrl+I: properties of the selection, or of the desktop', JSON.stringify(shown) === JSON.stringify(
        [[keys._desktopDir.get_uri()], ['file:///a', 'file:///b']]), shown);
    press(Gdk.KEY_o, CTRL);
    keys.picked = null;
    press(Gdk.KEY_o, CTRL);
    rec('Ctrl+O opens the selection, and does nothing without one', keys.opened === 1, keys.opened);
    press(Gdk.KEY_I, CTRL, SHIFT);
    rec('Ctrl+Shift+I inverts the selection, leaving out what Select All leaves out',
        keys._fileList.map(f => f.isSelected).join() === 'false,true,false', keys._fileList.map(f => f.isSelected));
    press(Gdk.KEY_r, CTRL);
    rec('Ctrl+R refreshes', keys.refreshed === 1, keys.refreshed);
    DBus.RemoteFileOperations = realOps;

    // ---- entries shared with Nautilus ----
    const last = () => JSON.stringify(dmCalls.at(-1) ?? null);
    const uri = rel => Gio.File.new_for_path(T(rel)).get_uri();
    Prefs.nautilusSettings.set_boolean('show-create-link', false);
    rec('Create Link follows the Files setting', !labels('a.txt').includes('Create Link'));
    Prefs.nautilusSettings.set_boolean('show-create-link', true);
    l = labels('a.txt');
    rec('file: Move to, Copy to, Create Link; no Paste Into Folder',
        ['Move to…', 'Copy to…', 'Create Link'].every(x => l.includes(x)) && !l.includes('Paste Into Folder'), l);
    const pasteItem = () => open('dir').find(([x]) => x === 'Paste Into Folder')?.[1];
    const emptyState = pasteItem()?.get_sensitive();
    clipboardHasFiles = true;
    const fullState = pasteItem()?.get_sensitive();
    pasteItem().activate();
    rec('folder: Paste Into Folder follows the clipboard', emptyState === false && fullState === true &&
        last() === JSON.stringify(['pasteInto', T('dir')]), [emptyState, fullState, last()]);
    activate('Create Link', 'a.txt', 'dir');
    rec('Create Link takes the selection', last() === JSON.stringify(['links', [uri('a.txt'), uri('dir')]]), last());

    for (const [label, isMove] of [['Move to…', true], ['Copy to…', false]]) {
        activate(label, 'a.txt');
        yield 500;
        const chooser = Gtk.Window.list_toplevels().find(w => w instanceof Gtk.FileChooserDialog);
        chooser.set_current_folder(T('dir'));
        yield 500;
        chooser.response(Gtk.ResponseType.ACCEPT);
        yield 300;
        rec(`${label} hands over files and folder`,
            last() === JSON.stringify(['transfer', [uri('a.txt')], T('dir'), isMove]), last());
    }

    const scripts = () => (open('a.txt', "we ird 'name\".txt").find(([x]) => x === 'Scripts')?.[1]
        .get_submenu().get_children() ?? []).filter(c => !(c instanceof Gtk.SeparatorMenuItem));
    rec('scripts submenu ends with Open Scripts Folder',
        JSON.stringify(scripts().map(c => c.get_label())) === '["probe","Open Scripts Folder"]',
        scripts().map(c => c.get_label()));
    scripts().at(-1).activate();
    rec('Open Scripts Folder opens it', last() === JSON.stringify(
        ['openFolder', DesktopIconsUtil.getScriptsDir().get_path()]), last());
    scripts()[0].activate();
    yield 800;
    const scriptLog = read(`${OUT}/script.log`)?.trim();
    rec('script runs in the desktop folder with relative names, as in Nautilus',
        scriptLog === `${TREE}|a.txt|we ird 'name".txt|${Gio.File.new_for_path(TREE).get_uri()}`, scriptLog);

    S.set_string('terminal-command', `${BIN}/fake-term`);
    activate('Run as a program', 'dir/go.sh');
    yield 800;
    const termLog = read(`${OUT}/term.log`)?.trim();
    rec('Run as a program: in a terminal, in its folder',
        termLog === `-e|${T('dir/go.sh')}|cwd=${T('dir')}`, termLog);
    const argv = (...a) => JSON.stringify(DesktopIconsUtil.terminalArgv(...a));
    rec('ptyxis always opens a new window in the folder',
        argv('/usr/bin/ptyxis', '/d', null) === '["/usr/bin/ptyxis","--new-window","-d","/d"]' &&
        argv('/usr/bin/ptyxis', '/d', ['/p q']) === '["/usr/bin/ptyxis","--new-window","-d","/d","--","/p q"]');
    rec('other terminals keep -e',
        argv('/usr/bin/kgx', '/d', ['/p']) === '["/usr/bin/kgx","-e","/p"]' &&
        argv('/usr/bin/kgx', '/d', null) === '["/usr/bin/kgx"]');

    // the portal is replaced: nothing may reach the real desktop
    const wall = [];
    let wallError = null;
    menu._portal = {
        set_wallpaper: (parent, u, flags, cancellable, done) => {
            wall.push([u, flags]);
            done(menu._portal, null);
        },
        set_wallpaper_finish: () => {
            if (wallError)
                throw wallError;
        },
    };
    const notes = [];
    dm.dbusManager = {doNotify: (...args) => notes.push(args)};
    const BG = 'Set as Background…';
    GLib.file_set_contents(T('pic.png'), 'png');
    rec('Set as Background: one image file only', labels('pic.png').includes(BG) &&
        !labels('a.txt').includes(BG) && !labels('pic.png', 'a.txt').includes(BG));
    activate(BG, 'pic.png');
    const Xdp = imports.gi.Xdp;
    rec('it asks the portal for a preview of the desktop background', JSON.stringify(wall) === JSON.stringify(
        [[uri('pic.png'), Xdp.WallpaperFlags.BACKGROUND | Xdp.WallpaperFlags.PREVIEW]]), wall);
    wallError = new GLib.Error(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED, 'cancelled');
    activate(BG, 'pic.png');
    const silent = notes.length === 0;
    wallError = new GLib.Error(Gio.IOErrorEnum, Gio.IOErrorEnum.FAILED, 'no portal');
    activate(BG, 'pic.png');
    rec('a cancelled preview is silent, a failure is reported',
        silent && notes.length === 1 && notes[0][1] === 'no portal', notes);
    delete dm.dbusManager;
    GLib.unlink(T('pic.png'));

    rec('pipe: no content entry', !labels('pipe').includes('Copy file content'), labels('pipe'));

    // like wl-copy: a process stays behind with whatever the parent had open
    const failed = [];
    dm.dbusManager = {doNotify: (...args) => failed.push(args)};
    menu._feed('header', ['sh', '-c', 'cat >/dev/null; sleep 20 >/dev/null & exit 3'], 'text');
    yield 800;
    rec('a failed clipboard tool is reported while its helper lives on',
        JSON.stringify(failed) === JSON.stringify([['header', 'sh']]), failed);
    delete dm.dbusManager;
    activate('Duplicate file', 'dup.txt');
    yield 800;
    rec('duplicate steps over a broken link', exists('dup (Duplicate 2).txt') && !exists('nowhere'));

    // ---- links and copies made by the desktop itself ----
    const linker = {_desktopDir: Gio.File.new_for_path(T('dir2')), dbusManager: null};
    for (let i = 0; i < 3; i++)
        DM.createLinks.call(linker, [uri('a.txt')]);
    const target = name => {
        try {
            return GLib.file_read_link(T(`dir2/${name}`));
        } catch {
            return null;
        }
    };
    rec('links are named as Nautilus names them',
        ['a.txt', 'Link to a.txt', 'Link to a.txt (2)'].every(n => target(n) === T('a.txt')));
    DM.createLinks.call({_desktopDir: Gio.File.new_for_path(TREE), dbusManager: null}, [uri('a.txt')]);
    let beside = null;
    try {
        beside = GLib.file_read_link(T('Link to a.txt'));
    } catch {}
    rec('a link beside its target is "Link to …"', beside === T('a.txt'));
    GLib.unlink(T('Link to a.txt'));

    const errors = [];
    const progress = {
        cancellable: new Gio.Cancellable(), setError: m => errors.push(m),
        incrementCompleted() {}, setCancelled() {}, setLabel() {}, setProgress() {}, setSecondaryLabel() {},
    };
    let done = null;
    imports.localFileOps.copyItemsWithProgress([uri('b.txt'), uri('dir2')], Gio.File.new_for_path(TREE).get_uri(),
        progress).then(ok => (done = ok)).catch(e => (done = e.message));
    yield 1500;
    rec('copy into its own folder makes "(Copy)", links stay links',
        done === true && read(T('b (Copy).txt')) === 'b\n' && read(T('b.txt')) === 'b\n' &&
        GLib.file_read_link(T('dir2 (Copy)/Link to a.txt')) === T('a.txt'), [done, errors]);
};

const loop = GLib.MainLoop.new(null, false);
const gen = steps();
const tick = () => {
    try {
        const r = gen.next();
        if (r.done) {
            loop.quit();
            return GLib.SOURCE_REMOVE;
        }
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, r.value, tick);
    } catch (e) {
        rec('harness crashed', false, `${e}\n${e.stack}`);
        loop.quit();
    }
    return GLib.SOURCE_REMOVE;
};
GLib.idle_add(GLib.PRIORITY_DEFAULT, tick);
loop.run();
for (const r of results)
    print(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.ok ? '' : `  -> ${r.detail}`}`);
print(`${results.filter(r => r.ok).length}/${results.length} passed`);
