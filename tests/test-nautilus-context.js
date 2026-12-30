// Nautilus Context: snapshot sync (install/update/backup/uninstall) against a
// throwaway XDG data dir, plus the invariant that every entry's on/off key is
// shared by the desktop menu, the Nautilus plugin and the schema.
// Run: gjs -m tests/run.js tests/test-nautilus-context.js
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const MOD = 'modules/alienware-desktop-enable-gnome@hsx2coder';
const moduleDir = Gio.File.new_for_path(MOD);

// Redirect GLib.get_user_data_dir() before nautilusSync.js is evaluated.
// GLib caches it on first use, and an earlier test in the same process (the
// runner goes in directory order, which btrfs changes when a file is
// rewritten) may already have pointed it at its own temp dir. Either way it
// must be a temp dir, never the real ~/.local/share.
const tmpRoot = GLib.dir_make_tmp('nautilus-ctx-XXXXXX');
GLib.setenv('XDG_DATA_HOME', tmpRoot, true);
const dataDir = GLib.get_user_data_dir();
const Sync = await import(`file://${GLib.get_current_dir()}/${MOD}/nautilusSync.js`);

const text = f => new TextDecoder().decode(Gio.File.new_for_path(f).load_contents(null)[1]);
const extDir = () => Sync.targetDir().get_path();
const write = (path, s) => Gio.File.new_for_path(path).replace_contents(
    new TextEncoder().encode(s), null, false, Gio.FileCreateFlags.NONE, null);
const exists = p => GLib.file_test(p, GLib.FileTest.EXISTS);
// Never touch the real ~/.local/share/nautilus-python: refuse to run unless
// the (possibly cached) data dir is a temp dir.
const guard = () => {
    if (!dataDir.startsWith(`${GLib.get_tmp_dir()}/`) ||
        extDir() !== `${dataDir}/nautilus-python/extensions`)
        throw new Error(`refusing to run: target dir not isolated (${extDir()})`);
};

export default [
    ['target dir is an isolated temp dir', () => guard()],
    ['every plugin key exists in the schema and in the desktop menu', () => {
        const schema = text(`${MOD}/schemas/org.gnome.shell.extensions.ding.gschema.xml`);
        // Entry rules of the desktop menus live in fileItemMenu.js, or in
        // desktopIconsUtil.js when the icon and empty-space menus share them.
        const menu = text(`${MOD}/app/fileItemMenu.js`) + text(`${MOD}/app/desktopIconsUtil.js`);
        for (const p of Sync.PLUGINS.filter(x => !x.style)) {
            if (!schema.includes(`name="${p.key}"`))
                throw new Error(`schema lacks ${p.key}`);
            const py = text(`${MOD}/nautilus/${p.file}`);
            if (!py.includes(`'${p.key}'`))
                throw new Error(`${p.file} does not read ${p.key}`);
            if (p.id !== 'git-emblems' && !menu.includes(`'${p.key}'`))
                throw new Error(`desktop menu does not read ${p.key}`);
        }
        if (!schema.includes(`name="${Sync.INTEGRATION_KEY}"`))
            throw new Error('schema lacks nautilus-integration');
    }],
    ['Git UI: label + command keys read on both sides, default "Open with Hsx2Git" / hsx2devtools --git', () => {
        const src = Gio.SettingsSchemaSource.new_from_directory(`${MOD}/schemas`,
            Gio.SettingsSchemaSource.get_default(), false);
        const settings = Gio.Settings.new_full(src.lookup(Sync.SCHEMA_ID, false),
            Gio.memory_settings_backend_new(), null);
        if (settings.get_string('git-ui-command') !== 'hsx2devtools --git')
            throw new Error(`default command: ${settings.get_string('git-ui-command')}`);
        if (settings.get_string('git-ui-label') !== 'Hsx2Git')
            throw new Error(`default label: ${settings.get_string('git-ui-label')}`);
        if (!settings.get_boolean('context-git-ui'))
            throw new Error('entry off by default');
        for (const f of ['app/desktopIconsUtil.js', 'nautilus/git_ui.py']) {
            const src2 = text(`${MOD}/${f}`);
            for (const key of ['git-ui-command', 'git-ui-label']) {
                if (!src2.includes(`'${key}'`))
                    throw new Error(`${f} does not read ${key}`);
            }
            // Same blank-label fallback on both sides.
            if (!src2.includes("'Hsx2Git'"))
                throw new Error(`${f} lacks the Hsx2Git fallback`);
        }
    }],
    ['menu glass: every key it reads is checked first and exists, one margin on both sides', () => {
        const py = text(`${MOD}/nautilus/menu_glass.py`);
        const GCM = 'modules/alienware-gnome-customizer-manager@hsx2coder';
        // a key missing from the schema aborts Files: all reads go through these lists
        for (const [name, object, schemaFile] of [
            ['SUITE_KEYS', '_suite', 'schemas/org.gnome.shell.extensions.alienware-suite.gschema.xml'],
            ['GCM_KEYS', '_gcm', `${GCM}/schemas/org.gnome.shell.extensions.gnome-customizer-manager.gschema.xml`],
        ]) {
            const list = py.match(new RegExp(`^${name} = \\((.*)\\)$`, 'm'))?.[1];
            const keys = [...list?.matchAll(/'([\w-]+)'/g) ?? []].map(m => m[1]);
            const schema = text(schemaFile);
            for (const key of keys) {
                if (!schema.includes(`name="${key}"`))
                    throw new Error(`schema lacks ${key}`);
            }
            const reads = [...py.matchAll(new RegExp(`${object}\\.get_\\w+\\('([\\w-]+)'\\)`, 'g'))];
            if (!reads.length)
                throw new Error(`no read through ${object}`);
            for (const [, key] of reads) {
                if (!keys.includes(key))
                    throw new Error(`${key} is read but not in ${name}`);
            }
        }
        const margin = py.match(/^MARGIN = (\d+)/m)?.[1];
        const shell = text(`${GCM}/subsystems/glass/desktopMenu.js`).match(/^const FILES_MARGIN = (\d+);/m)?.[1];
        if (!margin || margin !== shell)
            throw new Error(`MARGIN ${margin} != FILES_MARGIN ${shell}`);
    }],
    ['syncStyle installs only the look-only plugins, and only with integration on', () => {
        guard();
        Sync.uninstall();
        const on = value => ({get_boolean: () => value});
        if (Sync.syncStyle(moduleDir, on(false)) !== null)
            throw new Error('installed with integration off');
        const result = Sync.syncStyle(moduleDir, on(true));
        const wanted = Sync.PLUGINS.filter(x => x.style).map(x => x.file);
        if (!wanted.length || `${result.written}` !== `${wanted}` || result.errors.length)
            throw new Error(`wrote ${result.written}: ${result.errors}`);
        const others = Sync.PLUGINS.filter(x => !x.style && exists(`${extDir()}/${x.file}`));
        if (others.length)
            throw new Error(`also installed ${others.map(x => x.file)}`);
        Sync.uninstall();
    }],
    ['rendered plugins are marked, self-contained and valid Python', () => {
        for (const p of Sync.PLUGINS) {
            const src = Sync.renderPlugin(moduleDir, p);
            if (!src.slice(0, 200).includes(Sync.MARKER))
                throw new Error(`${p.file}: marker not in header`);
            if (src.includes('@@'))
                throw new Error(`${p.file}: unrendered placeholder`);
            if (src.includes('~/Scripts'))
                throw new Error(`${p.file}: depends on external helper scripts`);
            const out = `${tmpRoot}/check_${p.file}`;
            write(out, src);
            const [, , err, status] = GLib.spawn_command_line_sync(`python3 -I -m py_compile ${out}`);
            if (status !== 0)
                throw new Error(`${p.file}: ${new TextDecoder().decode(err)}`);
        }
    }],
    ['install writes all plugins, backs up a user file with the same name', () => {
        guard();
        GLib.mkdir_with_parents(extDir(), 0o755);
        write(`${extDir()}/duplicate.py`, '# my own duplicate plugin\n');
        write(`${extDir()}/open_with_antigravity.py`, '# legacy open-with\n');
        write(`${extDir()}/unrelated.py`, '# not ours, not replaced\n');
        const res = Sync.install(moduleDir);
        if (res.errors.length)
            throw new Error(res.errors.join('; '));
        if (res.written.length !== Sync.PLUGINS.length)
            throw new Error(`written ${res.written.length}`);
        if (res.backedUp.length !== 2)
            throw new Error(`backedUp ${JSON.stringify(res.backedUp)}`);
        if (exists(`${extDir()}/open_with_antigravity.py`))
            throw new Error('legacy plugin still in load dir');
        if (!exists(`${extDir()}/unrelated.py`))
            throw new Error('unrelated user plugin touched');
        for (const s of Sync.inspect(moduleDir)) {
            if (s.state !== Sync.State.CURRENT)
                throw new Error(`${s.plugin.file} is ${s.state}`);
        }
    }],
    ['second install is a no-op; edited managed file shows as outdated', () => {
        guard();
        const again = Sync.install(moduleDir);
        if (again.changed)
            throw new Error('idempotent install changed files');
        const f = `${extDir()}/copy_path.py`;
        write(f, `${text(f)}\n# local edit\n`);
        const st = Sync.inspect(moduleDir).find(s => s.plugin.file === 'copy_path.py').state;
        if (st !== Sync.State.OUTDATED)
            throw new Error(`expected outdated, got ${st}`);
        Sync.install(moduleDir);
    }],
    ['uninstall removes only managed files', () => {
        guard();
        const res = Sync.uninstall();
        if (res.removed.length !== Sync.PLUGINS.length)
            throw new Error(`removed ${res.removed.length}`);
        if (!exists(`${extDir()}/unrelated.py`))
            throw new Error('uninstall removed a user file');
        const backups = Sync.backupDir().enumerate_children('standard::name', 0, null);
        let n = 0;
        while (backups.next_file(null))
            n++;
        if (n !== 2)
            throw new Error(`expected 2 backups, found ${n}`);
    }],
    ['backups made within the same second never overwrite each other', () => {
        guard();
        for (let i = 0; i < 2; i++) {
            write(`${extDir()}/duplicate.py`, `# user copy ${i}\n`);
            const res = Sync.install(moduleDir);
            if (res.errors.length || res.backedUp.length !== 1)
                throw new Error(`round ${i}: ${JSON.stringify(res)}`);
        }
        const en = Sync.backupDir().enumerate_children('standard::name', 0, null);
        const names = [];
        let info;
        while ((info = en.next_file(null)))
            names.push(info.get_name());
        const dups = names.filter(n => n.startsWith('duplicate.py.'));
        if (dups.length !== 3)
            throw new Error(`expected 3 duplicate.py backups, got ${names.join(', ')}`);
        Sync.uninstall();
    }],
    ['syncIfEnabled installs only when nautilus-integration is on, never removes', () => {
        guard();
        const src = Gio.SettingsSchemaSource.new_from_directory(`${MOD}/schemas`,
            Gio.SettingsSchemaSource.get_default(), false);
        const settings = Gio.Settings.new_full(src.lookup(Sync.SCHEMA_ID, false),
            Gio.memory_settings_backend_new(), null);
        if (Sync.loadSettings(moduleDir) === null)
            throw new Error('loadSettings found no schema');
        settings.set_boolean(Sync.INTEGRATION_KEY, false);
        if (Sync.syncIfEnabled(moduleDir, settings) !== null)
            throw new Error('synced while off');
        if (exists(`${extDir()}/copy_path.py`))
            throw new Error('installed while off');
        settings.set_boolean(Sync.INTEGRATION_KEY, true);
        const res = Sync.syncIfEnabled(moduleDir, settings);
        if (!res || res.written.length !== Sync.PLUGINS.length)
            throw new Error(`on: ${JSON.stringify(res)}`);
        settings.set_boolean(Sync.INTEGRATION_KEY, false);
        Sync.syncIfEnabled(moduleDir, settings);
        if (!exists(`${extDir()}/copy_path.py`))
            throw new Error('syncIfEnabled removed plugins');
        Sync.reconcile(moduleDir, settings);
        if (exists(`${extDir()}/copy_path.py`))
            throw new Error('reconcile(off) kept plugins');
    }],
    ['findNautilusPython: detects lib64, multiarch and absence', () => {
        const root = `${tmpRoot}/fs`;
        const mk = rel => {
            GLib.mkdir_with_parents(`${root}/${rel}`, 0o755);
            write(`${root}/${rel}/libnautilus-python.so`, '\x7fELF');
        };
        if (Sync.findNautilusPython([`${root}/usr/lib64`, `${root}/usr/lib`]) !== null)
            throw new Error('found a library in an empty tree');
        mk('usr/lib/x86_64-linux-gnu/nautilus/extensions-4');
        const multi = Sync.findNautilusPython([`${root}/usr/lib64`, `${root}/usr/lib`]);
        if (!multi?.endsWith('x86_64-linux-gnu/nautilus/extensions-4/libnautilus-python.so'))
            throw new Error(`multiarch: ${multi}`);
        mk('usr/lib64/nautilus/extensions-4');
        const lib64 = Sync.findNautilusPython([`${root}/usr/lib64`, `${root}/usr/lib`]);
        if (lib64 !== `${root}/usr/lib64/nautilus/extensions-4/libnautilus-python.so`)
            throw new Error(`lib64: ${lib64}`);
    }],
];
