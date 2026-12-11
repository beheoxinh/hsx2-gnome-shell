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
        isValidDesktopFile: false, isTrash: false, isDrive: false, attributeCanExecute: false,
    };
}

let selection = [];
const dm = {
    getNumberOfSelectedItems: () => selection.length,
    getCurrentSelection: () => selection,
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
        DesktopIconsUtil.findGitRoot(T('link-to-repo')) === T('repo') &&
        DesktopIconsUtil.findGitRoot(T('link-to-s.txt')) === T('repo'),
        [DesktopIconsUtil.findGitRoot(T('link-to-repo')), DesktopIconsUtil.findGitRoot(T('link-to-s.txt'))]);
    rec('findGitRoot: missing path, link loop -> null',
        DesktopIconsUtil.findGitRoot(T('nope/x')) === null && DesktopIconsUtil.findGitRoot(T('loop1')) === null);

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
