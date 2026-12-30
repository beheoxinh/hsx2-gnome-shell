// Logic and metadata formatting of the portal file picker (lib/filePicker/).
import Gio from 'gi://Gio';

import {
    GRID_ZOOM_LEVELS, History, compareNames, complete, describeFilter, dialogHeaderInfo,
    dropTarget, duplicateName, formatAppName, gridZoomPercent, isAllFilesFilter, matchesQuery,
    nameError, parseBookmarks, parseDroppedPaths, parseState, rememberFolder, resolvePath,
    serializeBookmarks, splitTyped, startFolder, stemLength, stepGridSize, terminalArgv,
    uniqueName, uniqueSidebarFolders,
} from '../lib/filePicker/logic.js';
import {CaptionFormatter, toLanguageTag} from '../lib/filePicker/metadata.js';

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
            assertEqual(duplicateName('report.pdf', n => n === 'report (copy).pdf'), 'report (copy 2).pdf');
            assertEqual(duplicateName('archive.tar.gz', () => false), 'archive (copy).tar.gz');
            assertEqual(duplicateName('Makefile', () => false), 'Makefile (copy)');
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
        ['dropped text/uri-list parses local URIs, comments and duplicates', () => {
            const text = '# comment\r\nfile:///tmp/a%20b\r\nhttps://example.com\r\n~/docs\r\nfile:///tmp/a%20b\r\n';
            same(parseDroppedPaths(text, '/work', '/home/u'), ['/tmp/a b', '/home/u/docs']);
            same(parseDroppedPaths('  \n# only comment\n', '/work', '/home/u'), []);
        }],
        ['dropTarget resolves folders, single files and same-folder multi-file drops', () => {
            const dirs = new Set(['/a', '/b']);
            const files = new Set(['/a/one.txt', '/a/two.txt', '/b/other.txt']);
            const isDir = p => dirs.has(p);
            const exists = p => dirs.has(p) || files.has(p);
            same(dropTarget(['/gone'], isDir, exists), null);
            same(dropTarget(['/a', '/b/other.txt'], isDir, exists), {folder: '/a', files: []});
            same(dropTarget(['/a/one.txt'], isDir, exists), {folder: '/a', files: ['/a/one.txt']});
            same(dropTarget(['/gone', '/a/one.txt', '/a/two.txt', '/b/other.txt'], isDir, exists),
                {folder: '/a', files: ['/a/one.txt', '/a/two.txt']});
        }],
        ['terminalArgv builds per-terminal working directory flags', () => {
            same(terminalArgv('/usr/bin/ptyxis', '/tmp/x'), ['/usr/bin/ptyxis', '--new-window', '-d', '/tmp/x']);
            same(terminalArgv('/usr/bin/xdg-terminal-exec', '/tmp/x'), ['/usr/bin/xdg-terminal-exec', '--dir=/tmp/x']);
            same(terminalArgv('/usr/bin/gnome-terminal', '/tmp/x'), ['/usr/bin/gnome-terminal', '--working-directory', '/tmp/x']);
            same(terminalArgv('/usr/bin/kgx', '/tmp/x'), ['/usr/bin/kgx', '--working-directory', '/tmp/x']);
            same(terminalArgv('/usr/bin/kitty', '/tmp/x'), ['/usr/bin/kitty', '--directory', '/tmp/x']);
            same(terminalArgv('/usr/bin/konsole', '/tmp/x'), ['/usr/bin/konsole', '--workdir', '/tmp/x']);
            same(terminalArgv('/usr/bin/wezterm', '/tmp/x'), ['/usr/bin/wezterm', 'start', '--cwd', '/tmp/x']);
            same(terminalArgv('/usr/bin/xterm', '/tmp/x'), ['/usr/bin/xterm']);
        }],
        ['describeFilter shows expected extensions and detects All Files', () => {
            assert(isAllFilesFilter([]));
            assert(isAllFilesFilter([[0, '*']]));
            assert(isAllFilesFilter([[1, '*/*']]));
            assert(!isAllFilesFilter([[0, '*.png']]));
            same(describeFilter('Images', [[0, '*.png'], [1, 'image/jpeg'], [1, 'image/webp']]), {
                label: 'Images (*.png, *.jpg, *.webp)',
                shortPatterns: '*.png, *.jpg, *.webp',
                fullPatterns: '*.png, *.jpg, *.webp',
                allFiles: false,
            });
            assertEqual(describeFilter('Videos (*.mp4)', [[0, '*.mp4']]).label, 'Videos (*.mp4)');
            assertEqual(describeFilter('', [[1, 'video/*'], [1, 'image/gif']]).label, 'video/*, *.gif');
            assertEqual(describeFilter('Many', [
                [0, '*.a'], [0, '*.b'], [0, '*.c'], [0, '*.d'], [0, '*.e'], [0, '*.f'],
            ]).label, 'Many (*.a, *.b, *.c, *.d, +2)');
            assert(describeFilter('All', [[0, '*']]).allFiles);
        }],
        ['uniqueSidebarFolders removes duplicates against bookmarks, Home and mounts', () => {
            const dirs = new Set(['/home/u', '/home/u/Downloads', '/home/u/Work', '/mnt/data', '/home/u/Extra']);
            same(uniqueSidebarFolders(
                ['/home/u/Downloads', '/home/u/Work', '/mnt/data', '/home/u/Work', '/home/u/Gone', '/home/u/Extra'],
                ['/home/u', '/home/u/Downloads', '/mnt/data'],
                p => dirs.has(p),
                4
            ), ['/home/u/Work', '/home/u/Extra']);
        }],
        ['stepGridSize walks Nautilus zoom levels and resets cleanly', () => {
            assertEqual(stepGridSize(96, 1), 128);
            assertEqual(stepGridSize(128, 1), 160);
            assertEqual(stepGridSize(256, 1), GRID_ZOOM_LEVELS[GRID_ZOOM_LEVELS.length - 1]);
            assertEqual(stepGridSize(96, -1), 80);
            assertEqual(stepGridSize(48, -1), 48);
            assertEqual(stepGridSize(104, 1), 128);
            assertEqual(stepGridSize(104, -1), 96);
            assertEqual(stepGridSize(200, 0), 96);
            assertEqual(gridZoomPercent(96), 100);
            assertEqual(gridZoomPercent(192), 200);
        }],
        ['CaptionFormatter formats folder counts, dates, sizes, and permissions like Nautilus', () => {
            assertEqual(toLanguageTag('en_US.UTF-8'), 'en-US');
            assertEqual(toLanguageTag('vi_VN.UTF-8'), 'vi-VN');
            assertEqual(toLanguageTag('C'), 'en-US');

            const fmt = new CaptionFormatter({
                timeLocale: 'en-US', numberLocale: 'en-US', detailedDates: true, clock12h: false,
            });
            const dirInfo = new Gio.FileInfo();
            dirInfo.set_file_type(Gio.FileType.DIRECTORY);
            dirInfo.set_content_type('inode/directory');
            dirInfo.set_attribute_uint64('time::modified', 1767100000);
            dirInfo.set_attribute_uint32('unix::mode', 0o755);

            assertEqual(fmt.get('size', dirInfo, null), '');
            assertEqual(fmt.get('size', dirInfo, 0), '0 items');
            assertEqual(fmt.get('size', dirInfo, 1), '1 item');
            assertEqual(fmt.get('size', dirInfo, 1250), '1,250 items');
            assert(fmt.get('date_modified', dirInfo).includes(':'), 'detailed date includes time');
            assertEqual(fmt.get('permissions', dirInfo), 'drwxr-xr-x');

            const simple = new CaptionFormatter({
                timeLocale: 'en-US', numberLocale: 'en-US', detailedDates: false, clock12h: false,
            });
            const now = new Date(2026, 11, 30, 15, 0, 0).getTime();
            const today = new Date(2026, 11, 30, 9, 30, 0).getTime();
            const earlier = new Date(2026, 11, 20, 9, 30, 0).getTime();
            assert(simple.date(today, now).includes('9:30'), simple.date(today, now));
            assert(simple.date(earlier, now).length > 0);
        }],
        ['dialogHeaderInfo formats app name, badge, heading and subtitle per mode', () => {
            assertEqual(formatAppName('com.anthropic.Claude'), 'Claude');
            assertEqual(formatAppName('org.gnome.TextEditor.desktop'), 'Text Editor');
            assertEqual(formatAppName(''), null);

            const folder = dialogHeaderInfo({
                kind: 'OpenFile', appId: 'com.anthropic.Claude', title: 'Open workspace',
                folderMode: true,
            });
            assertEqual(folder.badge, 'Folder Selector');
            assertEqual(folder.badgeKind, 'folder');
            assertEqual(folder.heading, 'Open workspace');
            assert(folder.subtitle.startsWith('Claude · Choose a folder'), folder.subtitle);

            const multi = dialogHeaderInfo({
                kind: 'OpenFile', appId: 'com.google.Chrome', title: '', multiple: true,
            });
            assertEqual(multi.badge, 'Select Files');
            assertEqual(multi.heading, 'Open Files');
            assertEqual(multi.subtitle, 'Chrome · Select one or more files');

            const save = dialogHeaderInfo({kind: 'SaveFile', appId: '', title: 'Export'});
            assertEqual(save.badge, 'Save File');
            assertEqual(save.badgeKind, 'save');
            assertEqual(save.heading, 'Export');
        }],
    ];
}
