// Tests for the shared path / app / choice pickers in lib/ui. Only the helpers
// are exercised, except for the path row, whose case needs a display (it builds
// widgets, shows no window) and passes without one.
import Gtk from 'gi://Gtk?version=4.0';
import Adw from 'gi://Adw?version=1';
import GLib from 'gi://GLib';
import {rankItems} from '../lib/ui/searchList.js';
import {expandPath, contractPath, describePath, createPathRow, bindPathRow} from '../lib/ui/pathPicker.js';
import {programOf, replaceProgram, resolveCommand, appValue} from '../lib/ui/appPicker.js';

const fail = msg => {
    throw new Error(msg);
};
const eq = (a, b, what) => {
    if (a !== b)
        fail(`${what}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
};
const home = GLib.get_home_dir();

const findButton = (widget, icon) => {
    if (widget instanceof Gtk.Button && widget.icon_name === icon)
        return widget;
    for (let child = widget.get_first_child(); child; child = child.get_next_sibling()) {
        const found = findButton(child, icon);
        if (found)
            return found;
    }
    return null;
};

// what bindPathRow() needs of a Gio.Settings
const fakeSettings = values => ({
    get_string: key => values[key],
    set_string: (key, value) => (values[key] = value),
    connect: () => 1,
    disconnect: () => {},
});

export default [
    ['a picked or cleared path is saved without the apply button', () => {
        // false without a display; get_default() alone is null until GTK is up
        if (!Gtk.init_check())
            return;
        Adw.init();
        const values = {file: '/old/sample.webm'};
        const changed = [];
        const row = createPathRow({title: 'File', apply: true, onChanged: v => changed.push(v)});
        bindPathRow(fakeSettings(values), 'file', row);
        eq(changed.length, 0, 'showing the stored value is not a change');
        // the clear button goes the same way as a pick in the file dialog
        findButton(row, 'edit-clear-symbolic').emit('clicked');
        eq(values.file, '', 'bound setting');
        eq(JSON.stringify(changed), '[""]', 'onChanged, once');
    }],
    ['expandPath handles ~, $HOME and file:// URIs', () => {
        eq(expandPath('~'), home, '~');
        eq(expandPath('~/a/b'), `${home}/a/b`, '~/');
        eq(expandPath('$HOME/x'), `${home}/x`, '$HOME/');
        eq(expandPath('file:///tmp/a%20b'), '/tmp/a b', 'uri');
        eq(expandPath('  /etc  '), '/etc', 'trim');
        eq(expandPath(null), '', 'null');
    }],
    ['contractPath shows the home folder as ~', () => {
        eq(contractPath(`${home}/x`), '~/x', 'under home');
        eq(contractPath(home), '~', 'home');
        eq(contractPath(`${home}x/y`), `${home}x/y`, 'sibling with same prefix');
        eq(contractPath('/etc'), '/etc', 'outside');
    }],
    ['describePath checks the type for each mode', () => {
        eq(describePath('', 'open').state, 'empty', 'empty');
        eq(describePath('/etc', 'folder').state, 'ok', 'folder ok');
        eq(describePath('/etc', 'open').state, 'wrong-type', 'folder as file');
        eq(describePath('/etc/hostname', 'folder').state, 'wrong-type', 'file as folder');
        eq(describePath('/nonexistent-zz/q', 'open').state, 'missing', 'missing');
        eq(describePath('relative/path', 'open').state, 'missing', 'relative');
        eq(describePath('/tmp/new-file-zz.json', 'save').state, 'new', 'save new');
        eq(describePath('/bin/sh', 'program').state, 'ok', 'program');
    }],
    ['programOf skips env and VAR=value', () => {
        eq(programOf('firefox --new-window'), 'firefox', 'plain');
        eq(programOf('env GDK_BACKEND=x11 FOO=1 code %F'), 'code', 'env');
        eq(programOf('LANG=C ls'), 'ls', 'assignment');
        eq(programOf('"/opt/My App/run" --x'), '/opt/My App/run', 'quoted');
        eq(programOf('   '), '', 'blank');
    }],
    ['replaceProgram swaps only the program word', () => {
        eq(replaceProgram('foo --x %U', '/usr/bin/bar'), '/usr/bin/bar --x %U', 'plain');
        eq(replaceProgram('env A=1 foo "a b"', '/usr/bin/bar'), 'env A=1 /usr/bin/bar "a b"', 'env');
        eq(replaceProgram('', '/usr/bin/bar'), '/usr/bin/bar', 'empty');
        eq(replaceProgram('foo', '/opt/My App/run'), '"/opt/My App/run"', 'quotes a path with spaces');
        eq(replaceProgram('"/opt/My App/run" -v', '/usr/bin/x'), '/usr/bin/x -v', 'replaces a quoted program');
    }],
    ['resolveCommand finds programs on $PATH and flags missing ones', () => {
        eq(resolveCommand('sh -c true').state, 'ok', 'sh');
        eq(resolveCommand('').state, 'empty', 'empty');
        eq(resolveCommand('no-such-program-zz --x').state, 'missing', 'missing');
        eq(resolveCommand('/etc/hostname').state, 'not-executable', 'not executable');
    }],
    ['appValue returns the requested kind', () => {
        const entry = {id: 'org.x.App.desktop', base: 'org.x.App', wmClass: null, name: 'App',
            app: {get_commandline: () => 'app %U @@u %u @@'}};
        eq(appValue(entry, 'id'), 'org.x.App.desktop', 'id');
        eq(appValue(entry, 'base'), 'org.x.App', 'base');
        eq(appValue(entry, 'wmclass'), 'org.x.App', 'wmclass falls back to base');
        eq(appValue(entry, 'name'), 'App', 'name');
        eq(appValue(entry, 'exec'), 'app %U @@u %u @@', 'exec keeps field codes');
        eq(appValue(entry, 'command'), 'app', 'command strips field codes and markers');
    }],
    ['rankItems puts exact and prefix title matches first', () => {
        const items = [
            {id: 'a', title: 'Text Editor'},
            {id: 'b', title: 'Files', keys: 'editor'},
            {id: 'c', title: 'Editor'},
        ];
        eq(rankItems(items, 'editor').map(i => i.id).join(), 'c,a,b', 'order');
        eq(rankItems(items, 'text edit').map(i => i.id).join(), 'a', 'all words must match');
        eq(rankItems(items, '').length, 3, 'empty query keeps all');
    }],
];
