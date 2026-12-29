// The caption lines below the names of the desktop icons: their texts, the
// number of files in a folder, and the places of the icons in the larger cells.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const APP = `${GLib.get_current_dir()}/modules/alienware-desktop-enable-gnome@hsx2coder/app`;
const MANAGER = `${APP}/desktopManager.js`;
const CAPTIONS = `${APP}/captions.js`;
const FILE_ITEM = `${APP}/fileItem.js`;
const GRID = `${APP}/desktopGrid.js`;

imports.searchPath.unshift(APP);
const {CaptionText, toLanguageTag} = imports.captionText;
const {FolderCounter} = imports.folderCounter;
const {placeInOrder} = imports.orderedPlacement;
const {solve} = imports.rowLayout;

function equal(actual, expected, what) {
    const [a, b] = [actual, expected].map(value => JSON.stringify(value));
    if (a !== b)
        throw new Error(`${what}: expected ${b}, got ${a}`);
}

const sleep = ms => new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    resolve();
    return GLib.SOURCE_REMOVE;
}));

async function until(condition, what) {
    for (let i = 0; i < 300; i++) {
        if (condition())
            return;
        // eslint-disable-next-line no-await-in-loop
        await sleep(10);
    }
    throw new Error(`timed out: ${what}`);
}

// a method or accessor of a class: from its first line to the first "    }"
function member(path, name) {
    const [, bytes] = GLib.file_get_contents(path);
    const found = new TextDecoder().decode(bytes)
        .match(new RegExp(`^    (?:get |set )?${name} ?\\([^\\n]*\\{\\n[\\s\\S]*?^    \\}$`, 'gm'));
    if (!found)
        throw new Error(`${name}() not found in ${path}`);
    return found.join('\n');
}

function fileInfo({type = Gio.FileType.REGULAR, content = 'text/plain', symlink = false, ...attributes} = {}) {
    const info = new Gio.FileInfo();
    info.set_file_type(type);
    info.set_content_type(content);
    info.set_is_symlink(symlink);
    for (const [name, value] of Object.entries(attributes)) {
        const attribute = name.replace('__', '::');
        if (typeof value === 'string')
            info.set_attribute_string(attribute, value);
        else if (attribute === 'unix::mode')
            info.set_attribute_uint32(attribute, value);
        else
            info.set_attribute_uint64(attribute, value);
    }
    return info;
}

const texts = (options = {}, locale = 'vi-VN') =>
    Object.assign(new CaptionText({timeLocale: locale, numberLocale: locale}), options);
const at = (...parts) => new Date(...parts).getTime();
const ENUMS = {
    POSITION_ATTRIBUTE: 'metadata::nautilus-icon-position',
    CAPTION_POSITION_ATTRIBUTE: 'metadata::ding-compact-caption-position',
    WIDE_CAPTION_POSITION_ATTRIBUTE: 'metadata::ding-caption-position',
};

// a desktop icon with only the code that keeps its places
function placedItem(fields) {
    const stored = {};
    const members = ['savedCoordinates', 'savedCoordinatesFor', 'savedCell', 'hasCaptionCoordinates', 'hasWideCaptionPlace', 'places']
        .map(name => member(FILE_ITEM, name));
    const Item = new Function('Gio', 'Enums', 'print', `return class {\n${members.join('\n')}\n};`)(Gio, ENUMS, print);
    const item = Object.assign(new Item(), {
        uri: 'file:///x',
        _savedCoordinates: [10, 20],
        _captionCoordinates: undefined,
        _desktopManager: {captions: {shown: true}, noteOwnMetadataWrite() {}},
        file: {
            set_attributes_from_info(info) {
                for (const name of Object.values(ENUMS)) {
                    if (info.has_attribute(name))
                        stored[name] = info.get_attribute_string(name);
                }
            },
        },
    }, fields);
    return [item, stored];
}

// a desktop of 1920 × 1128, 18 × 7 cells of 106 × 161 with captions
function grid(fields, corner = [false, false]) {
    const members = ['addFileItemsInOrder', '_savedCellOf', 'countCells'].map(name => member(GRID, name));
    const Prefs = {get_start_corner: () => corner.slice()};
    const clamp = (value, least, most) => Math.min(Math.max(value, least), most);
    const methods = new Function('OrderedPlacement', 'Prefs', 'Enums', 'elementSpacing', 'DesktopIconsUtil',
        `return {${members.join(',\n')}};`)({placeInOrder}, Prefs, {StoredCoordinates: {PRESERVE: 0}}, 2, {clamp});
    return {
        ...methods, _width: 1920, _height: 1128, _maxColumns: 18, _maxRows: 7, _elementWidth: 106, _elementHeight: 161,
        _desktopManager: {captions: {getCellSize: () => [98, 153], getFullCellSize: () => [98, 153], getWideCellSize: () => [139, 132]}},
        coordinatesGlobalToLocal: (x, y) => [x, y],
        _isEmptyAt: () => true,
        ...fields,
    };
}

function added(screen, items) {
    const cells = [];
    screen._addFileItemTo = (_item, column, row) => cells.push([column, row]);
    screen.addFileItemsInOrder(items);
    return cells;
}

// Intl puts a narrow no-break space before AM and PM in some languages
const plain = text => text.replace(/\s/g, ' ');

const FULL_HD = {columns: 13, rows: 7, cellWidth: 147, cellHeight: 143, corner: [false, false], isFree: () => true};
const pixels = (cells, grid = FULL_HD) => cells.map(([column, row]) => [column * grid.cellWidth + 2, row * grid.cellHeight + 2]);

export default [
    ['the format locale becomes a language tag', () => {
        equal(['vi_VN.UTF-8', 'en_US.utf8', 'de_DE@euro', 'sr_RS@latin', 'C.UTF-8', 'POSIX', '', null].map(toLanguageTag),
            ['vi-VN', 'en-US', 'de-DE', 'sr-Latn-RS', 'en-US', 'en-US', 'en-US', 'en-US'], 'tags');
    }],
    ['a detailed date reads like in Nautilus', () => {
        const night = at(2026, 11, 27, 23, 8);
        equal(plain(texts({detailedDates: true, clock12h: true}).date(night)), '11:08 CH 27/12/2026', '12 h, vi');
        equal(plain(texts({detailedDates: true}).date(night)), '23:08 27/12/2026', '24 h, vi');
        equal(plain(texts({detailedDates: true}).date(at(2026, 11, 27, 0, 5))).startsWith('24'), false, 'midnight is not 24:05');
        equal(plain(texts({detailedDates: true, clock12h: true}, 'en-US').date(night)), '12/27/2026, 11:08 PM', '12 h, en');
    }],
    ['a simple date counts calendar days', () => {
        const now = at(2026, 11, 29, 0, 30);
        const text = (...parts) => plain(texts({}, 'en-US').date(at(...parts), now));
        equal([
            text(2026, 11, 29, 0, 10), text(2026, 11, 28, 23, 50), text(2026, 11, 27, 23, 50), text(2026, 11, 23),
            text(2026, 11, 22), text(2026, 11, 1), text(2026, 10, 27), text(2026, 0, 5), text(2025, 11, 20),
        ], ['Today, 00:10', 'Yesterday, 23:50', '2 days ago', '6 days ago',
            'Last week', '4 weeks ago', 'Last month', '11 months ago', 'Last year'], 'dates');
    }],
    ['sizes and numbers of items', () => {
        const caption = texts();
        const folder = fileInfo({type: Gio.FileType.DIRECTORY, standard__size: 4096});
        equal([null, 0, 1, 46, 12345].map(count => caption.get('size', folder, count)),
            ['', '0 items', '1 item', '46 items', '12.345 items'], 'folder');
        equal(caption.get('size', fileInfo({standard__size: 3900}), null).replace(',', '.').replace(/\s/, ' '), '3.9 kB', 'file');
    }],
    ['permissions, with the special bits', () => {
        const caption = texts();
        const mode = (value, more) => caption.get('permissions', fileInfo({unix__mode: value, ...more}), null);
        equal([
            mode(0o100644), mode(0o104755), mode(0o104644), mode(0o102755),
            mode(0o041777, {type: Gio.FileType.DIRECTORY}), mode(0o041776, {type: Gio.FileType.DIRECTORY}),
            mode(0o100755, {symlink: true}), caption.get('permissions', fileInfo(), null),
        ], ['-rw-r--r--', '-rwsr-xr-x', '-rwSr--r--', '-rwxr-sr-x', 'drwxrwxrwt', 'drwxrwxrwT', 'lrwxr-xr-x', ''], 'permissions');
    }],
    ['types, owners and unknown captions', () => {
        const caption = texts();
        const type = more => caption.get('type', fileInfo(more), null);
        equal([
            type(), type({content: 'image/png'}), type({content: 'inode/directory', type: Gio.FileType.DIRECTORY}),
            type({content: 'application/octet-stream'}), type({symlink: true}),
            type({symlink: true, type: Gio.FileType.SYMBOLIC_LINK}),
        ], ['Text', 'Image', 'Folder', 'Binary', 'Link to Text', 'Link (broken)'], 'types');
        const owner = more => caption.get('owner', fileInfo(more), null);
        equal([owner({'owner__user': GLib.get_user_name()}), owner({'owner__user': 'nobody-here', 'owner__user-real': 'Some One'}), owner({})],
            [`${GLib.get_user_name()} (You)`, 'Some One', ''], 'owners');
        equal(['none', 'where', 'starred', 'date_modified'].map(name => caption.get(name, fileInfo(), null)), ['', '', '', ''], 'nothing to show');
    }],
    ['the files of a folder are counted and followed', async () => {
        const dir = GLib.dir_make_tmp('captions-XXXXXX');
        const write = name => GLib.file_set_contents(`${dir}/${name}`, 'x');
        const file = Gio.File.new_for_path(dir);
        const uri = file.get_uri();
        const events = [];
        const counter = new FolderCounter((changedUri, contentsChanged) => events.push([changedUri === uri, contentsChanged]));
        try {
            ['a', 'b', '.hidden', 'old~'].forEach(write);
            counter.sync([{uri, file, id: '1'}]);
            equal(counter.getCount(uri), null, 'unknown at first');
            await until(() => counter.getCount(uri) === 2, 'first count');
            equal(events, [[true, false]], 'told once, with the same contents');
            write('c');
            GLib.mkdir_with_parents(`${dir}/d`, 0o755);
            await until(() => counter.getCount(uri) === 4, 'new files');
            equal(events.length, 2, 'a burst is one change');
            GLib.unlink(`${dir}/a`);
            await until(() => counter.getCount(uri) === 3, 'deleted file');
            counter.setRules({showHidden: true});
            await until(() => counter.getCount(uri) === 5, 'hidden files');
            counter.sync([{uri, file, id: '2'}]);
            equal(counter.getCount(uri), null, 'another folder in the same place starts again');
            await until(() => counter.getCount(uri) === 5, 'the other folder');
            counter.setRules({countItems: false});
            await sleep(100);
            const before = events.length;
            write('e');
            await until(() => events.length > before, 'contents changed without counting');
            equal([counter.getCount(uri), events.at(-1)], [null, [true, true]], 'not counted');
            counter.sync([]);
            const after = events.length;
            write('f');
            await sleep(500);
            equal(events.length, after, 'nothing after the end');
        } finally {
            counter.sync([]);
            const children = file.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
            for (const info of children)
                children.get_child(info).delete(null);
            children.close(null);
            file.delete(null);
        }
    }],
    ['a folder that cannot be read has no number', async () => {
        const events = [];
        const counter = new FolderCounter((...event) => events.push(event));
        const file = Gio.File.new_for_path('/nonexistent-captions-test');
        counter.sync([{uri: file.get_uri(), file, id: '1'}]);
        await sleep(200);
        equal([counter.getCount(file.get_uri()), events], [null, []], 'missing folder');
        counter.sync([]);
    }],
    ['icons keep their order in larger cells', () => {
        // two columns of 101 × 100 cells, 10 and 7 icons, on a grid of 13 × 7
        const points = [...Array(10).keys()].map(row => [2, row * 100 + 2])
            .concat([...Array(7).keys()].map(row => [103, row * 100 + 2]));
        const cells = placeInOrder(points, FULL_HD);
        equal(cells.map(([column, row]) => column * 7 + row), [...Array(17).keys()], 'reading order');
        equal(placeInOrder(pixels(cells), FULL_HD), cells, 'the result is stable');
        const without = cells.filter((_cell, i) => i !== 3);
        equal(placeInOrder(pixels(without), FULL_HD), without, 'a deleted icon leaves a gap');
    }],
    ['icons stay where there is room', () => {
        const cells = [[0, 0], [0, 3], [5, 2], [12, 6]];
        equal(placeInOrder(pixels(cells), FULL_HD), cells, 'sparse icons');
        const mirrored = {...FULL_HD, corner: [true, true]};
        equal(placeInOrder(pixels(cells), mirrored), cells, 'from the opposite corner');
    }],
    ['no two icons share a cell, even on a full grid', () => {
        for (const corner of [[false, false], [true, false], [false, true], [true, true]]) {
            const grid = {columns: 4, rows: 3, cellWidth: 100, cellHeight: 100, corner, isFree: (column, row) => column !== 1 || row !== 1};
            const points = [...Array(11).keys()].map(i => [350 - i * 7, i * 25]);
            const cells = placeInOrder(points, grid);
            equal(new Set(cells.map(String)).size, 11, `different cells, ${corner}`);
            equal(cells.every(([column, row]) => column >= 0 && column < 4 && row >= 0 && row < 3 && grid.isFree(column, row)), true,
                `free cells, ${corner}`);
        }
    }],
    ['the places with and without captions are independent', () => {
        const [item, stored] = placedItem();
        const captions = item._desktopManager.captions;
        equal([item.savedCoordinates, item.hasCaptionCoordinates], [[10, 20], false], 'starts from the other layout');
        const initial = item.places;
        item.savedCoordinates = [30, 40, 50, 60];
        equal([item.savedCoordinates, item.hasCaptionCoordinates], [[30, 40], true], 'its own place');
        captions.shown = false;
        equal(item.savedCoordinates, [10, 20], 'the old place is still there');
        equal(Object.values(stored), ['10,20', '30,40'], 'both are stored');
        captions.shown = true;
        item.savedCoordinates = null;
        equal(item.savedCoordinates, null, 'cleared: any free cell, not the old place');
        item.places = initial;
        equal([item.savedCoordinates, item.hasCaptionCoordinates], [[10, 20], false], 'put back');
        equal([stored[ENUMS.POSITION_ATTRIBUTE], stored[ENUMS.CAPTION_POSITION_ATTRIBUTE]], ['10,20', ''], 'put back on disk');
    }],
    ['a place among the wider cells counts until there is a new one', () => {
        const [item, stored] = placedItem({_wideCaptionCoordinates: [149, 30]});
        equal([item.savedCoordinates, item.hasWideCaptionPlace], [[149, 30], true], 'the wide place');
        item.savedCoordinates = [108, 30];
        equal([item.savedCoordinates, item.hasWideCaptionPlace], [[108, 30], false], 'the new one wins');
        equal(ENUMS.WIDE_CAPTION_POSITION_ATTRIBUTE in stored, false, 'the wide one stays on disk');
        item.savedCoordinates = null;
        equal([item.savedCoordinates, item._wideCaptionCoordinates, stored[ENUMS.WIDE_CAPTION_POSITION_ATTRIBUTE]],
            [null, undefined, ''], 'taken off the grid: it does not come back');
    }],
    ['places from wider cells keep their column and row', () => {
        // 1920 × 1128 with captions: cells of 147 × 141 then, of 106 × 161 now
        const cells = [[0, 0], [0, 3], [1, 0], [2, 1]];
        const placed = wide => added(grid(), cells.map(([column, row]) => ({
            hasWideCaptionPlace: wide,
            hasCaptionCoordinates: false,
            savedCoordinates: [column * 147 + 2, row * 141 + 2],
        })));
        equal(placed(true), cells, 'the same cells');
        equal(placed(false)[3], [3, 1], 'as pixels of today they would move apart');
    }],
    ['pixels saved with the dates shown keep their column and row without them', () => {
        const cells = [[0, 0], [0, 3], [1, 6], [2, 1]];
        const low = grid({_maxRows: 9, _elementHeight: 125});
        equal(added(low, cells.map(([column, row]) => ({
            hasCaptionCoordinates: true,
            savedCoordinates: [column * 106 + 2, row * 161 + 2],
        }))), cells, 'the same cells');
    }],
    ['a saved cell wins over pixels, also from the far edge', () => {
        const item = savedCell => ({savedCell, savedCoordinates: [2, 2]});
        equal(added(grid(), [item([3, 5]), item([-1, -1]), item([40, 2])]), [[3, 5], [17, 6], [17, 2]], 'cells');
        equal(added(grid({}, [false, true]), [{hasCaptionCoordinates: false, savedCoordinates: [2, 6 * 161 + 2]}]),
            [[0, 6]], 'pixels on a grid that starts at the bottom');
        equal(added(grid({_maxRows: 9}, [false, true]), [{hasCaptionCoordinates: false, savedCoordinates: [2, 6 * 161 + 2]}]),
            [[0, 8]], 'more rows: still in the last one');
    }],
    ['a row is as high as its tallest icon', () => {
        const icons = [{column: 0, row: 0, height: 120}, {column: 1, row: 0, height: 160}, {column: 0, row: 2, height: 140}];
        equal(solve(icons, {columns: 2, rows: 5, height: 1000, emptyHeight: 120}),
            {cells: [[0, 0], [1, 0], [0, 2]], heights: [160, 120, 140, 120, 120]}, 'heights');
    }],
    ['columns are as deep as the desktop is high', () => {
        const flow = height => ({column: 0, row: 0, height, flows: true});
        const size = {columns: 3, rows: 8, height: 1124, emptyHeight: 122};
        const short = solve([...Array(17)].map(() => flow(122)), size);
        equal(short.cells.filter(([column]) => column === 0).length, 8, 'short names: eight rows');
        const long = solve([...Array(17)].map(() => flow(158)), size);
        equal(long.cells.filter(([column]) => column === 0).length, 7, 'long names: seven');
        equal(long.cells[7], [1, 0], 'on down the next column');
        const one = solve([flow(122), ...[...Array(5)].map(() => flow(122)), flow(158)], size);
        equal(one.heights[6], 158, 'only its row is higher');
    }],
    ['an icon that no longer fits goes up its column', () => {
        const icons = [{column: 1, row: 0, height: 300}, {column: 0, row: 3, height: 100}, {column: 1, row: 3, height: 100}];
        const {cells, heights} = solve(icons, {columns: 2, rows: 4, height: 500, emptyHeight: 100});
        equal([cells, heights.slice(0, 3)], [[[1, 0], [0, 2], [1, 2]], [300, 100, 100]], 'moved up');
        const taken = solve([{column: 0, row: 0, height: 200}, {column: 0, row: 1, height: 200},
            {column: 0, row: 2, height: 200}], {columns: 2, rows: 3, height: 400, emptyHeight: 200});
        equal(taken.cells, [[0, 0], [0, 1], [1, 0]], 'its column is full: the next one');
    }],
    ['more icons than there is room for are all seen', () => {
        const icons = [...Array(4)].map((_, row) => ({column: 0, row, height: 200}));
        const {cells, heights} = solve(icons, {columns: 1, rows: 4, height: 400, emptyHeight: 100});
        equal([cells, heights], [[[0, 0], [0, 1], [0, 2], [0, 3]], [100, 100, 100, 100]], 'squeezed');
    }],
    ['rows move the icons and keep their cells', () => {
        const members = ['layoutRows', '_setRowHeights', '_rowTop', '_rowHeight', '_setItemPlace', '_emptyGridStatus',
            '_setGridUse', 'cellOf', 'cellCodeOf'].map(name => member(GRID, name));
        for (const bottom of [false, true]) {
            const Prefs = {get_start_corner: () => [false, bottom], get_icon_size: () => 48};
            const Grid = new Function('Prefs', 'RowLayout', 'elementSpacing', 'ITEM_FRAME',
                `return class {\n${members.join('\n')}\n};`)(Prefs, {solve}, 2, 10);
            const moved = {};
            const item = (uri, nameHeight) => ({
                uri,
                container: uri,
                getNameHeight: () => nameHeight,
                setCoordinates(x, y, width, height) {
                    this.at = [y, height];
                },
            });
            const items = [item('a', 59), item('b', 21)];
            const screen = Object.assign(new Grid(), {
                _variableRows: true, _width: 200, _rowsHeight: 1000, _maxColumns: 2, _maxRows: 4, _capacity: 4,
                _elementWidth: 100, _elementHeight: 158, _belowName: 45, _leastRow: 122, _mostRow: 158,
                _container: {move: (widget, x, y) => (moved[widget] = [x, y])},
                _window: {queue_draw() {}},
                coordinatesLocalToGlobal: (x, y) => [x, y],
            });
            const row = k => bottom ? 3 - k : k;
            screen._fileItems = {a: [0, row(0), items[0], false, true], b: [0, row(1), items[1], false, false]};
            screen.layoutRows();
            equal(screen._rowTop(row(0)), bottom ? 1000 - 158 : 0, `first row, from the ${bottom ? 'bottom' : 'top'}`);
            equal(items[1].at, [(bottom ? 1000 - 158 - 122 : 158) + 2, 118], 'the second row follows the first');
            equal(moved.b, [2, items[1].at[0]], 'the icon is moved');
            equal(items[0].savedCoordinates, [2, items[0].at[0]], 'its place is saved with the final pixels');
            equal(screen.cellCodeOf(items[1]), [0, bottom ? -2 : 1], 'cells counted from the start edge');
            equal(screen._freeCells, 2, 'two cells taken');
            // an icon that went down a column by itself stays when the one above it leaves
            screen._fileItems = {a: [0, row(0), items[0], true, false], b: [0, row(1), items[1], true, false]};
            screen.layoutRows();
            delete screen._fileItems.a;
            screen.layoutRows();
            equal(screen.cellOf(items[1]), [0, row(1)], 'it keeps its cell');
        }
    }],
    ['dates can be left out of the captions', () => {
        const captions = new Function('Prefs', 'CaptionText', 'MAX_CAPTIONS',
            `return {${member(CAPTIONS, '_readTypes')}};`);
        const read = hidden => {
            const reader = captions({desktopSettings: {get_boolean: () => true}, iconViewSettings: 'nautilus'},
                {CaptionText}, 3);
            reader._read = (settings, key) => settings === 'nautilus' ? ['size', 'date_modified', 'none'] : hidden;
            reader._readCountRules = () => {};
            reader._readTypes();
            return [reader._types, reader._allTypes];
        };
        equal(read(false), [['size', 'date_modified'], ['size', 'date_modified']], 'as Nautilus');
        equal(read(true), [['size'], ['size', 'date_modified']], 'without the date');
    }],
    ['a place among the captions names its cell', () => {
        const [item, stored] = placedItem({_grid: {cellCodeOf: () => [2, -1]}});
        item.savedCoordinates = [30, 40];
        equal([item.savedCoordinates, item.savedCell, stored[ENUMS.CAPTION_POSITION_ATTRIBUTE]],
            [[30, 40], [2, -1], '30,40,2,-1'], 'cell');
        item._desktopManager.captions.shown = false;
        item.savedCoordinates = [50, 60];
        equal([item.savedCell, stored[ENUMS.POSITION_ATTRIBUTE], stored[ENUMS.CAPTION_POSITION_ATTRIBUTE]],
            [null, '50,60', '30,40,2,-1'], 'without captions only pixels');
        const read = new Function(`return {${member(FILE_ITEM, '_readCoordinatesFromAttribute')}};`)();
        equal(['30,40,2,-1', '30,40', '30,40,x,1', '30'].map(value =>
            read._readCoordinatesFromAttribute({get_attribute_as_string: () => value}, 'a')),
        [[30, 40, 2, -1], [30, 40], [30, 40], null], 'read back');
    }],
    ['cells follow the size of the icons', () => {
        let iconSize = 48;
        const members = ['getCellSize', 'getFullCellSize', 'getLineHeights', 'getWideCellSize', '_getTextSize']
            .map(name => member(CAPTIONS, name));
        const captions = new Function('Prefs', 'WIDTH_FRAME', 'FRAME', `return {${members.join(',\n')}};`)(
            {get_icon_size: () => iconSize, get_desired_width: () => 90, get_desired_height: () => 90}, 10, 14);
        captions._textSizes = new Map();
        captions._types = ['size'];
        captions._allTypes = ['size', 'date_modified'];
        captions._measure = types => ({labelWidth: iconSize + 36, nameHeight: 57, lineNameHeight: 19, wideNameHeight: 38,
            captionHeight: types.length > 1 ? 48 : 15, dateWidth: 125, lineHeight: 15});
        equal(captions.getCellSize(true), [94, 120], 'small: the frame is not reserved');
        equal(captions.getFullCellSize(), [94, 153], 'with all the captions of Nautilus');
        equal(captions.getLineHeights(), {name: 19, captions: 15}, 'lines');
        equal(captions.getWideCellSize(), [139, 130], 'the wider cells had two lines of a name');
        iconSize = 96;
        equal(captions.getCellSize(true), [142, 168], 'large, measured again');
        equal(captions.getCellSize(false), [90, 90], 'without captions');
    }],
    ['a name has a third line only next to captions', () => {
        const item = new Function('Captions', `return {${member(`${APP}/desktopIconItem.js`, '_setCaptions')}};`)(
            {Captions: {newLabel: () => ({set_text() {}, destroy() {}})}});
        let lines = null;
        item._label = {set_lines: count => (lines = count)};
        item._labelContainer = {pack_start() {}};
        item._captionLabels = [];
        item._desktopManager = {darkText: false};
        item._setCaptions(['46 items', '11:08']);
        equal(lines, 3, 'with captions');
        item._setCaptions([]);
        equal(lines, 2, 'without captions');
    }],
    ['a name does not break right after its first characters', () => {
        const item = new Function(`return {${member(`${APP}/desktopIconItem.js`, '_setLabelName')}};`)();
        item._eventBox = {set_tooltip_text() {}};
        item._label = {};
        const shown = name => {
            item._setLabelName(name);
            return item._label.label;
        };
        equal(shown('2.Requiment_Performance.xlsx'), '2.Requiment_\u200BPerformance.\u200Bxlsx', 'number first');
        equal(shown('claude-academy-notes'), 'claude-\u200Bacademy-\u200Bnotes', 'as before');
    }],
    ['captions only show when every icon fits', () => {
        const check = new Function(`return {${member(MANAGER, '_haveRoomForCaptions')}};`)();
        const desktop = left => ({countCells: () => [2, 2], containsPoint: x => x >= left && x < left + 100});
        const room = (places, desktops = [desktop(0), desktop(100)], wanted = true) => ({
            ...check,
            captions: {wanted, getCellSize: () => [1, 1]},
            _desktops: desktops,
            _everyItem: () => places.map(x => ({savedCoordinatesFor: () => x === null ? null : [x, 0]})),
        })._haveRoomForCaptions();
        equal([
            room([1, 2, 3, 4]), room([1, 2, 3, 4, 5]), room([1, 2, 3, 4, 101, 102, 103, 104]),
            room([1, null, null, null, null, null, null, null]), room([1, null, null, null, null, null, null, null, null]),
            room([1, 2, 3, 4, 5], [desktop(0)], false), room([1, 2, 3, 4, 5], []),
        ], [true, false, true, true, false, true, true], 'room');
    }],
];
