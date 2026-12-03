// Pure-function tests for the shared path / app / choice pickers in lib/ui
// (no display needed: only the helpers are exercised).
import 'gi://Gtk?version=4.0';
import GLib from 'gi://GLib';
import {rankItems} from '../lib/ui/searchList.js';
import {expandPath, contractPath, describePath} from '../lib/ui/pathPicker.js';
import {programOf, replaceProgram, resolveCommand, appValue} from '../lib/ui/appPicker.js';

const fail = msg => {
    throw new Error(msg);
};
const eq = (a, b, what) => {
    if (a !== b)
        fail(`${what}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
};
const home = GLib.get_home_dir();

export default [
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
