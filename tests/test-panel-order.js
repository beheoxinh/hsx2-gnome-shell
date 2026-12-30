// The top bar keeps its order across the Shell's session mode rebuilds, and
// the Command Menu buttons keep the order their index asks for.
import {installPanelKeeper, uninstallPanelKeeper} from '../lib/panelKeeper.js';
import {menuSlots} from '../modules/alienware-topbar@hsx2coder/subsystems/widgets/command-menu/slots.js';

class Box {
    children = [];
    insert(child, index) {
        child.parent?.remove(child);
        this.children.splice(Math.min(index, this.children.length), 0, child);
        child.parent = this;
    }
    remove(child) {
        this.children.splice(this.children.indexOf(child), 1);
        child.parent = null;
    }
}

const container = () => ({
    parent: null,
    visible: true,
    get_parent() {
        return this.parent;
    },
});

// the parts of gnome-shell's Panel that a rebuild goes through
class Panel {
    statusArea = {};
    left = new Box();
    center = new Box();
    _updatePanel(mode) {
        this._hideIndicators();
        this._updateBox(mode.left, this.left);
        this._updateBox(mode.center, this.center);
    }
    _hideIndicators() {
        for (const role of ['activities', 'dateMenu']) {
            if (this.statusArea[role])
                this.statusArea[role].container.visible = false;
        }
    }
    _updateBox(roles, box) {
        const n = box.children.length;
        roles.forEach((role, i) => {
            const item = this.statusArea[role] ??= {container: container()};
            item.container.visible = true;
            box.insert(item.container, i + n);
        });
    }
    add(role, index, box) {
        this.statusArea[role] = {container: container()};
        box.insert(this.statusArea[role].container, index);
    }
    order(box) {
        return box.children.map(c => Object.keys(this.statusArea)
            .find(role => this.statusArea[role].container === c)).join(' ');
    }
}

const USER = {left: ['activities'], center: ['dateMenu']};
const LOCKED = {left: [], center: []};

function lockUnlock(panel, sessionMode, rebuilds = 1) {
    sessionMode.isLocked = true;
    for (let i = 0; i < rebuilds; i++)
        panel._updatePanel(LOCKED);
    sessionMode.isLocked = false;
    panel._updatePanel(USER);
}

function suiteBar() {
    const panel = new Panel();
    panel._updatePanel(USER);
    panel.add('menu0', 1, panel.left);
    panel.add('menu1', 2, panel.left);
    panel.add('monitor', 0, panel.center);
    return panel;
}

export function run({assert}) {
    const cases = [];
    const test = (name, fn) => cases.push([name, fn]);

    test('stock rebuild puts Activities behind the menus (the bug)', () => {
        const panel = suiteBar();
        lockUnlock(panel, {isLocked: false});
        assert(panel.order(panel.left) === 'menu0 menu1 activities', panel.order(panel.left));
    });

    test('kept panel: order and hidden items survive lock and unlock', () => {
        const panel = suiteBar();
        const sessionMode = {isLocked: false};
        installPanelKeeper(panel, sessionMode);
        try {
            panel.statusArea.dateMenu.container.visible = false; // the suite hid it
            lockUnlock(panel, sessionMode, 2);
            assert(panel.order(panel.left) === 'activities menu0 menu1', panel.order(panel.left));
            assert(panel.order(panel.center) === 'monitor dateMenu', panel.order(panel.center));
            assert(panel.statusArea.activities.container.visible, 'Activities must show again');
            assert(!panel.statusArea.dateMenu.container.visible, 'the hidden clock came back');
            // a second cycle starts from a fresh snapshot
            panel.statusArea.dateMenu.container.visible = true;
            lockUnlock(panel, sessionMode);
            assert(panel.statusArea.dateMenu.container.visible, 'the shown clock stayed hidden');
        } finally {
            uninstallPanelKeeper();
        }
    });

    test('an item that left the bar is placed by the Shell again', () => {
        const panel = suiteBar();
        const sessionMode = {isLocked: false};
        installPanelKeeper(panel, sessionMode);
        try {
            panel.left.remove(panel.statusArea.activities.container);
            panel._updatePanel(USER);
            assert(panel.statusArea.activities.container.parent === panel.left, 'not re-added');
        } finally {
            uninstallPanelKeeper();
        }
    });

    test('uninstall restores the Shell methods', () => {
        const panel = suiteBar();
        installPanelKeeper(panel, {isLocked: false});
        uninstallPanelKeeper();
        assert(!Object.hasOwn(panel, '_updateBox') && !Object.hasOwn(panel, '_hideIndicators'),
            'wrappers left behind');
    });

    const layout = menus => menuSlots(menus).map(m => `${m.id}@${m.slot}`).join(' ');

    test('menu slots: explicit indexes are inserted in ascending order', () => {
        assert(layout([{index: 4}, {index: 3}, {index: 2}, {index: 1}]) === '3@1 2@2 1@3 0@4');
        assert(layout([{index: 1}, {index: 2}, {index: 3}]) === '0@1 1@2 2@3');
    });

    test('menu slots: Auto keeps the list order after Activities', () => {
        assert(layout([{}, {}, {}]) === '0@1 1@2 2@3', layout([{}, {}, {}]));
        assert(layout([{index: 3}, {}]) === '0@3 1@4');
    });

    test('menu slots: same index keeps the list order, sides are separate', () => {
        assert(layout([{index: 1}, {index: 1}]) === '0@1 1@2');
        assert(layout([{position: 'right'}, {}, {position: 'right'}]) === '0@1 1@1 2@2',
            layout([{position: 'right'}, {}, {position: 'right'}]));
        assert(layout([{index: 0, position: 'nowhere'}]) === '0@0');
    });

    return cases;
}
