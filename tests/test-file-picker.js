// Logic of the portal file picker (lib/filePicker/logic.js).
import {
    History, compareNames, complete, matchesQuery, nameError, parseBookmarks, parseState,
    rememberFolder, resolvePath, serializeBookmarks, splitTyped, startFolder, stemLength,
    uniqueName,
} from '../lib/filePicker/logic.js';

export async function run({assert, assertEqual}) {
    const same = (a, b) => assertEqual(JSON.stringify(a), JSON.stringify(b));
    return [
        ['names sort with numbers in order', () => {
            same(['f10', 'F2', 'a'].sort(compareNames), ['a', 'F2', 'f10']);
        }],
        ['search ignores case and Vietnamese accents', () => {
            assert(matchesQuery('Ghi chú đơn hàng.txt', 'ghi don'));
            assert(matchesQuery('BÁO CÁO.pdf', 'bao cao'));
            assert(!matchesQuery('notes.txt', 'ghi'));
        }],
        ['typed paths expand ~, relative parts and file URIs', () => {
            assertEqual(resolvePath('~/a', '/x', '/home/u'), '/home/u/a');
            assertEqual(resolvePath('../b', '/x/y'), '/x/b');
            assertEqual(resolvePath('file:///tmp/a%20b', '/'), '/tmp/a b');
            assertEqual(resolvePath('  ', '/'), null);
        }],
        ['Tab completes to the common prefix', () => {
            const entries = [{name: 'Documents', isDir: true}, {name: 'Downloads', isDir: true},
                {name: '.cache', isDir: true}];
            same(splitTyped('~/Do'), ['~/', 'Do']);
            assertEqual(complete('~/d', entries).text, '~/Do');
            assertEqual(complete('~/Doc', entries).text, '~/Documents/');
            assertEqual(complete('~/zz', entries).text, '~/zz');
            same(complete('~/', entries).matches, ['Documents', 'Downloads']);
            same(complete('~/.c', entries).matches, ['.cache']);
        }],
        ['history walks back and forward', () => {
            const history = new History();
            for (const path of ['/a', '/b', '/b', '/c'])
                history.push(path);
            assertEqual(history.back(), '/b');
            assertEqual(history.back(), '/a');
            assert(!history.canBack);
            assertEqual(history.forward(), '/b');
            history.push('/d');
            assert(!history.canForward);
        }],
        ['bad names are refused', () => {
            for (const name of ['', '.', '..', 'a/b', 'x'.repeat(256)])
                assert(nameError(name), name);
            assertEqual(nameError('ok.txt'), null);
        }],
        ['new names do not collide; Save As selects the stem', () => {
            assertEqual(uniqueName('New Folder', n => n === 'New Folder'), 'New Folder 2');
            assertEqual(stemLength('report.pdf'), 6);
            assertEqual(stemLength('a.tar.gz'), 1);
            assertEqual(stemLength('.bashrc'), 7);
        }],
        ['bookmarks round-trip with and without labels', () => {
            const text = 'file:///a\nfile:///b%20c My B\n';
            assertEqual(serializeBookmarks(parseBookmarks(text)), text);
        }],
        ['broken or foreign state falls back to defaults', () => {
            same(parseState('nonsense').recentFolders, []);
            const state = parseState('{"view":7,"recentFolders":["/a"],"folders":[]}');
            same(state.recentFolders, ['/a']);
            same(state.folders, {});
            assertEqual(state.view, undefined);
        }],
        ['a dialog reopens where the app was last', () => {
            const state = parseState('{}');
            rememberFolder(state, 'app.one', '/one');
            rememberFolder(state, '', '/two');
            const isDir = path => path !== '/gone';
            assertEqual(startFolder({}, state, 'app.one', isDir, '/h'), '/one');
            assertEqual(startFolder({}, state, 'other', isDir, '/h'), '/two');
            assertEqual(startFolder({folder: '/asked'}, state, 'app.one', isDir, '/h'), '/asked');
            assertEqual(startFolder({folder: '/gone'}, state, 'app.one', isDir, '/h'), '/one');
            assertEqual(startFolder({file: '/f/x.txt'}, state, 'app.one', isDir, '/h'), '/f');
            assertEqual(startFolder({folder: '/a/b/../c/'}, state, 'x', isDir, '/h'), '/a/c');
            assertEqual(startFolder({}, parseState('{}'), 'a', isDir, '/h'), '/h');
        }],
        ['the start folder preference never overrides what the app asks for', () => {
            const state = parseState('{}');
            rememberFolder(state, 'app', '/last');
            const isDir = path => path !== '/gone';
            const start = (asked, prefs) => startFolder(asked, state, 'app', isDir, '/h', prefs);
            assertEqual(start({}, {startIn: 'home'}), '/h');
            assertEqual(start({}, {startIn: 'fixed', fixed: '/fix'}), '/fix');
            assertEqual(start({}, {startIn: 'fixed', fixed: '/gone'}), '/h');
            assertEqual(start({folder: '/asked'}, {startIn: 'fixed', fixed: '/fix'}), '/asked');
        }],
    ];
}
