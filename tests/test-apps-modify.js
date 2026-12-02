// Apps Modify: .desktop scan/override/hide/duplicate logic against throwaway
// XDG dirs. Run: gjs -m tests/run.js tests/test-apps-modify.js
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const MOD = 'modules/alienware-desktop-enable-gnome@hsx2coder';

// GLib caches the user data dir on first use, and an earlier test in the
// same process may already have pointed it at its own temp dir. Either way
// it must be a temp dir, never the real ~/.local/share.
const root = GLib.dir_make_tmp('apps-modify-XXXXXX');
GLib.setenv('XDG_DATA_HOME', `${root}/home`, true);
GLib.setenv('XDG_CURRENT_DESKTOP', 'GNOME', true);
const home = GLib.get_user_data_dir();
const sys = `${root}/sys`;
const flat = `${root}/flatpak/exports/share`;
const D = await import(`file://${GLib.get_current_dir()}/${MOD}/appsModify/desktopFiles.js`);
const DIRS = [`${home}/applications`, `${sys}/applications`, `${flat}/applications`];

const write = (path, s) => {
    GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
    GLib.file_set_contents(path, s);
};
const exists = p => GLib.file_test(p, GLib.FileTest.EXISTS);
const entry = (name, exec, extra = '') =>
    `[Desktop Entry]\nType=Application\nName=${name}\nExec=${exec}\nIcon=x\n${extra}`;

const guard = () => {
    if (!D.userDir().startsWith(`${GLib.get_tmp_dir()}/`) || D.userDir() !== `${home}/applications`)
        throw new Error(`refusing to run: user dir not isolated (${D.userDir()})`);
};
guard();

// Fixture: system app, its identical override, a user-only app with the
// same command under another ID, a hidden NoDisplay helper, a Flatpak app,
// a subdir app and backup clutter.
write(`${sys}/applications/editor.desktop`, entry('Editor', 'editor %F'));
write(`${home}/applications/editor.desktop`, entry('Editor', 'editor %F'));
write(`${sys}/applications/term.desktop`, entry('Terminal', 'term'));
write(`${home}/applications/editor-1.desktop`, entry('Editor', 'editor %U'));
write(`${sys}/applications/helper.desktop`, entry('Helper', 'editor', 'NoDisplay=true\n'));
write(`${sys}/applications/kde-only.desktop`, entry('Kde', 'kde', 'OnlyShowIn=KDE;\n'));
write(`${sys}/applications/gone.desktop`, entry('Gone', 'gone', 'TryExec=/nonexistent/bin/gone\n'));
write(`${flat}/applications/org.x.App.desktop`,
    entry('Flat', '/usr/bin/flatpak run --command=x org.x.App @@u %U @@'));
write(`${sys}/applications/sub/tool.desktop`, entry('Tool', 'tool'));
write(`${home}/applications/editor-1.desktop.bak`, 'junk');
write(`${home}/applications/term.desktop.bak-20260101`, 'junk');
write(`${home}/applications/notes.txt`, 'keep');
write(`${home}/applications/broken.desktop`, 'not a key file');

const byId = () => new Map(D.scan(DIRS).map(e => [e.id, e]));

export default [
    ['user dir follows XDG_DATA_HOME (test isolation)', () => guard()],
    ['scan resolves IDs: user wins, system is shadowed', () => {
        const m = byId();
        const ed = m.get('editor.desktop');
        if (ed.source !== D.Source.USER || ed.shadowed.length !== 1 || !D.isOverride(ed))
            throw new Error(`editor: ${JSON.stringify(ed)}`);
        if (m.get('term.desktop').source !== D.Source.SYSTEM)
            throw new Error('term should be system');
        if (m.get('org.x.App.desktop').source !== D.Source.FLATPAK)
            throw new Error('flatpak source not detected');
        if (!m.has('sub-tool.desktop'))
            throw new Error('subdir ID should be sub-tool.desktop');
        if (!m.get('broken.desktop').error)
            throw new Error('broken file should carry an error');
    }],
    ['visibility follows NoDisplay, OnlyShowIn and TryExec', () => {
        const m = byId();
        if (m.get('helper.desktop').visible || m.get('kde-only.desktop').visible || m.get('gone.desktop').visible)
            throw new Error('hidden launchers reported visible');
        if (!m.get('term.desktop').visible)
            throw new Error('term should be visible');
    }],
    ['normalizeExec drops field codes and flatpak markers', () => {
        if (D.normalizeExec('editor %F') !== D.normalizeExec('editor  %U'))
            throw new Error('field codes not dropped');
        const n = D.normalizeExec('/usr/bin/flatpak run --command=x org.x.App @@u %U @@');
        if (n !== '/usr/bin/flatpak run --command=x org.x.App')
            throw new Error(n);
    }],
    ['findDuplicates: redundant override, same exec, same name, backups', () => {
        const d = D.findDuplicates(D.scan(DIRS));
        if (d.redundant.map(e => e.id).join() !== 'editor.desktop')
            throw new Error(`redundant: ${d.redundant.map(e => e.id)}`);
        const exec = d.sameExec.find(g => g.key === 'editor');
        if (!exec || exec.entries.length !== 2)
            throw new Error(`sameExec: ${JSON.stringify(d.sameExec.map(g => g.key))}`);
        if (exec.entries.some(e => e.id === 'helper.desktop'))
            throw new Error('NoDisplay launcher must not count as duplicate');
        if (!d.sameName.find(g => g.key === 'editor'))
            throw new Error('sameName missing editor');
        const names = d.backups.map(p => GLib.path_get_basename(p)).join();
        if (names !== 'editor-1.desktop.bak,term.desktop.bak-20260101')
            throw new Error(`backups: ${names}`);
    }],
    ['create refuses invalid IDs, broken text and existing files', () => {
        let threw = 0;
        try { D.create('../evil.desktop', entry('a', 'b')); } catch { threw++; }
        try { D.create('noext', entry('a', 'b')); } catch { threw++; }
        try { D.create('ok.desktop', 'garbage'); } catch { threw++; }
        try { D.create('ok.desktop', '[Other]\nA=1\n'); } catch { threw++; }
        try { D.create('editor-1.desktop', entry('a', 'b')); } catch { threw++; }
        if (threw !== 5)
            throw new Error(`only ${threw}/5 rejected`);
        if (exists(`${home}/applications/ok.desktop`))
            throw new Error('broken text reached the disk');
        const p = D.create('new-app.desktop', entry('New', 'new'));
        if (p !== `${home}/applications/new-app.desktop` || !exists(p))
            throw new Error(p);
    }],
    ['write refuses paths outside the user dir', () => {
        for (const p of [`${sys}/applications/term.desktop`, `${home}/applications/../x.desktop`, `${home}/applications/a.txt`]) {
            let ok = true;
            try { D.write(p, entry('a', 'b')); } catch { ok = false; }
            if (ok)
                throw new Error(`accepted ${p}`);
        }
    }],
    ['targetFor: user files in place (subdirs too), others as flat overrides', () => {
        const nested = `${home}/applications/vendor/x.desktop`;
        if (D.targetFor(nested) !== nested)
            throw new Error(D.targetFor(nested));
        if (D.targetFor(`${sys}/applications/sub/tool.desktop`) !== `${home}/applications/sub-tool.desktop`)
            throw new Error(D.targetFor(`${sys}/applications/sub/tool.desktop`));
    }],
    ['isBackupName and quoteExecArg', () => {
        for (const n of ['a.desktop~', 'a.desktop.bak', 'a.desktop.bak-igpu', 'a.desktop-old'])
            if (!D.isBackupName(n)) throw new Error(`missed ${n}`);
        for (const n of ['a.desktop', 'a.desktopx', 'desktop.bak', 'ai.opencode.desktop.desktop'])
            if (D.isBackupName(n)) throw new Error(`false positive ${n}`);
        const cases = [
            ['/usr/bin/app', '/usr/bin/app'],
            ['/home/x/My App/run.sh', '"/home/x/My App/run.sh"'],
            ['/a/50%/b', '/a/50%%/b'],
            ['/a/"q"$x`y\\z', '"/a/\\"q\\"\\$x\\`y\\\\z"'],
        ];
        for (const [i, o] of cases)
            if (D.quoteExecArg(i) !== o) throw new Error(`${i} -> ${D.quoteExecArg(i)}`);
    }],
    ['currentPath/isStale notice an override made after the scan', () => {
        const kde = byId().get('kde-only.desktop');
        if (D.isStale(kde) || D.currentPath(kde) !== kde.path)
            throw new Error('fresh entry reported stale');
        write(`${home}/applications/kde-only.desktop`, entry('Kde', 'kde2'));
        if (D.currentPath(kde) !== `${home}/applications/kde-only.desktop` || !D.isStale(kde))
            throw new Error('override not noticed');
        let threw = false;
        try { D.remove(kde); } catch { threw = true; }
        if (!threw)
            throw new Error('remove acted on a stale entry');
    }],
    ['remove: system app gets a hidden override, user-only app is trashed', () => {
        const m = byId();
        if (D.remove(m.get('term.desktop')) !== 'hidden')
            throw new Error('system app should be hidden');
        const term = byId().get('term.desktop');
        if (!term.hidden || term.visible || !D.isOverride(term))
            throw new Error(`term after hide: ${JSON.stringify(term)}`);
        // Unhiding an untouched system app drops the override again.
        let trashed = true;
        try {
            D.unhide(term);
        } catch (e) {
            trashed = false; // no Trash on this filesystem (tmpfs): skip
            print(`  (trash unavailable: ${e.message})`);
        }
        if (trashed && exists(`${home}/applications/term.desktop`))
            throw new Error('override should be gone after unhide');
    }],
    ['resolvePath follows the desktop ID when the user copy is gone', () => {
        const gone = `${home}/applications/term.desktop`;
        GLib.unlink(gone);
        const p = D.resolvePath(gone, DIRS);
        if (p !== `${sys}/applications/term.desktop`)
            throw new Error(`resolved to ${p}`);
        if (D.resolvePath(`${home}/applications/never-existed-xyz.desktop`, DIRS) !== null)
            throw new Error('unknown ID resolved');
    }],
    ['windowTemplate builds a valid launcher from a window', () => {
        const kf = D.parseText(D.windowTemplate({
            name: 'My Tool', argv: ['/opt/my tool/run', '--x=50%'], wmClass: 'MyTool', icon: '',
        }));
        const get = k => kf.get_string(D.GROUP, k);
        if (get('Exec') !== '"/opt/my tool/run" --x=50%%')
            throw new Error(get('Exec'));
        if (get('StartupWMClass') !== 'MyTool' || get('Name') !== 'My Tool' || get('Icon') !== 'application-x-executable')
            throw new Error(D.windowTemplate({name: 'My Tool', wmClass: 'MyTool'}));
        const flat = D.parseText(D.windowTemplate({name: 'F', argv: ['/app/bin/f'], sandboxId: 'org.x.F'}));
        if (flat.get_string(D.GROUP, 'Exec') !== 'flatpak run org.x.F')
            throw new Error('sandboxed app should run through flatpak');
        if (!D.isTemplatePath(`${D.templateDir()}/a.desktop`) || D.isTemplatePath(`${home}/applications/a.desktop`))
            throw new Error('isTemplatePath');
    }],
    ['trash refuses files outside the user dir', () => {
        try {
            D.trash(`${sys}/applications/term.desktop`);
        } catch {
            return;
        }
        throw new Error('trash accepted a system file');
    }],
    ['suggestId avoids taken names', () => {
        const id = D.suggestId('Fresh App!', new Set());
        if (id !== 'fresh-app.desktop')
            throw new Error(id);
        if (D.suggestId('Fresh App', new Set([id])) !== 'fresh-app-2.desktop')
            throw new Error('taken set ignored');
        write(`${home}/applications/fresh-app.desktop`, entry('x', 'y'));
        if (D.suggestId('Fresh App') !== 'fresh-app-2.desktop')
            throw new Error(D.suggestId('Fresh App'));
        if (D.suggestId('Ứng dụng') !== 'ung-dung.desktop')
            throw new Error(D.suggestId('Ứng dụng'));
    }],
    ['suggestId and create keep clear of installed IDs', () => {
        if (D.suggestId('Term', new Set(), DIRS) !== 'term-2.desktop')
            throw new Error(D.suggestId('Term', new Set(), DIRS));
        let threw = false;
        try { D.create('term.desktop', entry('Mine', 'mine'), DIRS); } catch { threw = true; }
        if (!threw || exists(`${home}/applications/term.desktop`))
            throw new Error('create replaced an installed launcher');
    }],
    ['resolvePath prefers a user copy made after the path was cached', () => {
        const sysPath = `${sys}/applications/term.desktop`;
        write(`${home}/applications/term.desktop`, entry('Terminal', 'term --mine'));
        if (D.resolvePath(sysPath, DIRS) !== `${home}/applications/term.desktop`)
            throw new Error(D.resolvePath(sysPath, DIRS));
        GLib.unlink(`${home}/applications/term.desktop`);
        if (D.resolvePath(sysPath, DIRS) !== sysPath)
            throw new Error('installed file not found again');
    }],
    ['installedFor finds an installed launcher in a subdirectory', () => {
        // fixture: ${sys}/applications/sub/tool.desktop, ID "sub-tool.desktop"
        const mine = `${home}/applications/sub-tool.desktop`;
        write(mine, entry('Tool', 'tool --mine'));
        try {
            if (D.installedFor(mine, DIRS) !== `${sys}/applications/sub/tool.desktop`)
                throw new Error(String(D.installedFor(mine, DIRS)));
            if (D.installedFor(`${home}/applications/only-mine.desktop`, DIRS) !== null)
                throw new Error('user-only launcher reported as installed');
        } finally {
            GLib.unlink(mine);
        }
    }],
    ['desktopIdFor is relative to the applications dir it is in', () => {
        if (D.desktopIdFor(`${home}/applications/vendor/applications/x.desktop`) !== 'vendor-applications-x.desktop')
            throw new Error(D.desktopIdFor(`${home}/applications/vendor/applications/x.desktop`));
    }],
    ['outdated: installed file newer and different', () => {
        const mine = `${home}/applications/upd.desktop`, inst = `${sys}/applications/upd.desktop`;
        write(inst, entry('Upd', 'upd', 'Actions=a;\n\n[Desktop Action a]\nName=A\nExec=upd -a\n'));
        write(mine, entry('Upd', 'upd --gpu'));
        const setTime = (p, sec) => Gio.File.new_for_path(p).set_attribute_uint64(
            'time::modified', sec, Gio.FileQueryInfoFlags.NONE, null);
        setTime(mine, 1000000);
        if (byId().get('upd.desktop').outdated !== true)
            throw new Error('newer installed file not flagged');
        if (D.installedFor(mine, DIRS) !== inst)
            throw new Error(D.installedFor(mine, DIRS));
        setTime(inst, 900000);
        if (byId().get('upd.desktop').outdated)
            throw new Error('older installed file flagged');

        const diff = D.diffKeys(D.loadKeyFile(mine), D.loadKeyFile(inst));
        const keys = diff.map(d => `${d.group}/${d.key}`).sort().join();
        if (keys !== 'Desktop Action a/Exec,Desktop Action a/Name,Desktop Entry/Actions,Desktop Entry/Exec')
            throw new Error(keys);
        const kf = D.takeInstalled(D.loadKeyFile(mine), D.loadKeyFile(inst),
            diff.filter(d => d.key !== 'Exec' || d.group !== D.GROUP));
        if (D.getString(kf, 'Exec') !== 'upd --gpu' || kf.get_string('Desktop Action a', 'Exec') !== 'upd -a')
            throw new Error(D.toText(kf));
        // Taking "not set" back removes the key, and an emptied action group.
        const back = D.takeInstalled(kf, D.loadKeyFile(mine), D.diffKeys(kf, D.loadKeyFile(mine)));
        if (back.has_group('Desktop Action a') || D.getString(back, 'Actions'))
            throw new Error(D.toText(back));
    }],
    ['replaceExecProgram keeps the arguments', () => {
        const cases = [
            ['editor %F', '/opt/ed', '/opt/ed %F'],
            ['"/a b/c" --x %U', '/z', '/z --x %U'],
            ['"/a \\"q\\" b" -n', '/my app/run', '"/my app/run" -n'],
            ['', '/p q', '"/p q"'],
            ['single', '/new', '/new'],
        ];
        for (const [exec, prog, want] of cases) {
            const got = D.replaceExecProgram(exec, prog);
            if (got !== want)
                throw new Error(`${exec} + ${prog} -> ${got}`);
        }
    }],
];
