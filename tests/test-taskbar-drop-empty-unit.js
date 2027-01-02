// Unit tests: Taskbar.acceptDrop for an app dragged in from the app grid, with
// fake favourites and icons; no Shell or Clutter, only the source text.
import GLib from 'gi://GLib';

const SOURCE = 'modules/alienware-dash-to-panel@hsx2coder/taskbar.js';

class DragPlaceholderItem {}

const apps = new Map();
const app = id => {
    if (!apps.has(id))
        apps.set(id, {get_id: () => id, is_window_backed: () => false});
    return apps.get(id);
};

// what handleDragOver leaves behind for a source that is not a taskbar icon
const fromGrid = id => ({app: app(id), _dashItemContainer: new DragPlaceholderItem()});
const icon = (id, isLauncher = false) => ({app: app(id), isLauncher, _dashItemContainer: {}});

// icons: the taskbar as it is at the drop; dragFrom: where the dragged one began
function drop({favorites = [], icons, source, dragFrom, taskbarProps = {}}) {
    const text = new TextDecoder().decode(GLib.file_get_contents(SOURCE)[1]);
    const from = text.indexOf('  acceptDrop(source) {');
    const to = text.indexOf('  _onShowAppsButtonToggled()');
    const calls = [];
    const appFavorites = {
        isFavorite: id => favorites.includes(id),
        getFavorites: () => favorites.map(app),
        addFavoriteAtPos: (id, pos) => calls.push(['add', id, pos]),
        moveFavoriteToPos: (id, pos) => calls.push(['move', id, pos]),
        removeFavorite: id => calls.push(['remove', id]),
        emit: () => {},
    };
    const taskbar = new Function('DragPlaceholderItem', 'AppFavorites', 'AppIcons',
        `return ({${text.slice(from, to)}});`)(
        DragPlaceholderItem,
        {getAppFavorites: () => appFavorites},
        {getInterestingWindows: () => []});
    Object.assign(taskbar, {
        _settings: {is_writable: () => true},
        isGroupApps: true,
        showFavorites: true,
        allowSplitApps: false,
        dtpPanel: {monitor: null},
        _scheduleOverflowLayout() {},
        _getAppIcons: () => [...icons],
        _dragInfo: [dragFrom, source],
    }, taskbarProps);
    const accepted = taskbar.acceptDrop(source);
    return {accepted, calls: JSON.stringify(calls)};
}

/**
 * The whole gesture on favourites and then running apps, each 10 px wide: an app
 * from the grid is held at `x` of the icon row and released. Returns the pin calls.
 */
function dragFromGrid({favorites, running = [], hidden = [], x}) {
    const text = new TextDecoder().decode(GLib.file_get_contents(SOURCE)[1]);
    const method = (start, end) => text.slice(text.indexOf(start), text.indexOf(end));
    const calls = [];
    const appFavorites = {
        isFavorite: id => favorites.includes(id),
        getFavorites: () => favorites.map(app),
        addFavoriteAtPos: (id, pos) => calls.push(['add', id, pos]),
        emit() {},
    };
    const taskbar = new Function('DragPlaceholderItem', 'AppFavorites', 'AppIcons', 'Main', 'DND', 'Utils',
        `return ({${method('  handleDragOver(source', '  // Draggable target interface')},
            ${method('  acceptDrop(source) {', '  _onShowAppsButtonToggled()')}});`)(
        DragPlaceholderItem,
        {getAppFavorites: () => appFavorites},
        {getInterestingWindows: () => []},
        {xdndHandler: 'xdnd'},
        {DragMotionResult: {}},
        {findIndex: (array, test) => array.findIndex(test), ensureActorVisibleInScrollView() {}});
    const box = [...favorites, ...running].map(id => {
        const delegate = {app: app(id), _dashItemContainer: {visible: !hidden.includes(id)}};
        delegate._dashItemContainer.delegate = delegate;
        return delegate._dashItemContainer;
    });
    const layout = () => box.filter(item => item.visible !== false)
        .forEach((item, i) => Object.assign(item, {x: i * 10, width: 10}));
    const source = {app: app('n')};
    Object.assign(taskbar, {
        _settings: {is_writable: () => true},
        isGroupApps: true,
        showFavorites: true,
        allowSplitApps: false,
        dtpPanel: {monitor: null, geom: {vertical: false}},
        _scheduleOverflowLayout() {},
        _scrollView: {hadjustment: {value: 0}, get_allocation_box: () => ({x1: 0, y1: 0})},
        _box: {
            contains: () => false,
            get_children: () => box,
            insert_child_above(item) {
                item.delegate = source;
                box.push(item);
                layout();
            },
            set_child_at_index(item, index) {
                box.splice(box.indexOf(item), 1);
                box.splice(index, 0, item);
                layout();
            },
        },
        _getAppIcons: () => box.map(item => item.delegate),
    });
    layout();
    // motion events keep coming while the pointer rests
    for (let i = 0; i < 3; i++)
        taskbar.handleDragOver(source, null, x, 0);
    taskbar.acceptDrop(source);
    return JSON.stringify(calls);
}

export function run({assertEqual: eq}) {
    const n = () => fromGrid('n');
    const pinnedAt = pos => JSON.stringify([['add', 'n', pos]]);

    return [
        ['unit: the first app dragged onto an empty taskbar is pinned', () => {
            const source = n();
            const {accepted, calls} = drop({icons: [source], source, dragFrom: 0});
            eq(accepted, true);
            eq(calls, pinnedAt(0));
        }],
        ['unit: dropped in front of running apps only, pinned first', () => {
            const source = n();
            const {calls} = drop({icons: [source, icon('r'), icon('s')], source, dragFrom: 2});
            eq(calls, pinnedAt(0));
        }],
        ['unit: behind the last favourite with nothing after it, pinned', () => {
            const source = n();
            const {calls} = drop({favorites: ['a', 'b'], icons: [icon('a'), icon('b'), source], source, dragFrom: 2});
            eq(calls, pinnedAt(2));
        }],
        ['unit: behind the last favourite with a running app after it, pinned', () => {
            const source = n();
            const {calls} = drop({favorites: ['a'], icons: [icon('a'), source, icon('r')], source, dragFrom: 2});
            eq(calls, pinnedAt(1));
        }],
        ['unit: a favourite hidden from the taskbar counts in the position', () => {
            const source = n();
            const {calls} = drop({favorites: ['hidden', 'a'], icons: [icon('a'), source], source, dragFrom: 1});
            eq(calls, pinnedAt(2));
        }],
        ['unit: behind a running app, not pinned', () => {
            const source = n();
            const {calls} = drop({favorites: ['a'], icons: [icon('a'), icon('r'), source], source, dragFrom: 2});
            eq(calls, '[]');
        }],
        ['unit: an app that is a favourite already is moved, not added', () => {
            const source = n();
            const {calls} = drop({favorites: ['a', 'n'], icons: [source, icon('a')], source, dragFrom: 1});
            eq(calls, JSON.stringify([['move', 'n', 0]]));
        }],
        ['unit: a running taskbar icon behind the last favourite is only reordered', () => {
            const source = icon('r');
            const {calls} = drop({favorites: ['a'], icons: [icon('a'), source, icon('s')], source, dragFrom: 2});
            eq(calls, '[]');
        }],
        ['unit: a taskbar icon put back changes no favourite', () => {
            const source = icon('a');
            const {accepted, calls} = drop({icons: [source], source, dragFrom: 0});
            eq(accepted, true);
            eq(calls, '[]');
        }],
        ['unit: with favourites hidden nothing is pinned', () => {
            const source = n();
            const {calls} = drop({icons: [source], source, dragFrom: 0, taskbarProps: {showFavorites: false}});
            eq(calls, '[]');
        }],
        ['unit: with launchers, only a launcher or nothing may be in front', () => {
            const launchers = {isGroupApps: false, usingLaunchers: true, allowSplitApps: true};
            let source = n();
            const behindLauncher = drop({favorites: ['a'], icons: [icon('a', true), source, icon('a')],
                source, dragFrom: 2, taskbarProps: launchers});
            eq(behindLauncher.calls, pinnedAt(1), 'behind the launcher');
            source = n();
            const behindWindow = drop({favorites: ['a'], icons: [icon('a', true), icon('a'), source],
                source, dragFrom: 2, taskbarProps: launchers});
            eq(behindWindow.calls, '[]', 'behind a window of a favourite app');
        }],
        ['unit: the half of the last favourite under the pointer says on which side to pin', () => {
            const icons = {favorites: ['a', 'b'], running: ['r']};
            eq(dragFromGrid({...icons, x: 18}), pinnedAt(2), 'right half: behind it');
            eq(dragFromGrid({...icons, x: 12}), pinnedAt(1), 'left half: in front of it');
        }],
        ['unit: a running app hidden in an overflow stack is not in front of the drop', () => {
            eq(dragFromGrid({favorites: ['a', 'b'], running: ['r'], hidden: ['r'], x: 25}), pinnedAt(2));
            eq(dragFromGrid({favorites: ['a'], running: ['r', 's'], hidden: ['r'], x: 27}), '[]',
                'behind a running app that shows');
        }],
        ['unit: with every icon in front of the drop hidden, pinned behind the last favourite there', () => {
            eq(dragFromGrid({favorites: ['a', 'b', 'c'], hidden: ['a', 'b'], x: 2}), pinnedAt(2));
            eq(dragFromGrid({favorites: ['a', 'b'], running: ['r', 's'], hidden: ['a', 'b', 'r'], x: 2}),
                pinnedAt(2), 'a hidden running app is not the reference');
            const away = (id, isLauncher) => ({...icon(id, isLauncher), _dashItemContainer: {visible: false}});
            const source = n();
            const {calls} = drop({favorites: ['a', 'b'], source, dragFrom: 3,
                icons: [away('a', true), away('b', true), away('a', false), source],
                taskbarProps: {isGroupApps: false, usingLaunchers: true, allowSplitApps: true}});
            eq(calls, pinnedAt(2), 'behind the last launcher');
        }],
    ];
}
