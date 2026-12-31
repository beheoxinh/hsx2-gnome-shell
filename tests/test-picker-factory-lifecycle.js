// Headless unit tests. Only the factory, constructor, destroy and request
// lifecycle are real; GTK, D-Bus, filesystem navigation and timers are fakes.
import Gio from 'gi://Gio';

function read(path) {
    const [, bytes] = Gio.File.new_for_path(path).load_contents(null);
    return new TextDecoder().decode(bytes);
}
const pickerSrc = read('lib/filePicker/window.js');
const portalSrc = read('tools/portal-picker/picker.js');

function harness(fail = '') {
    const events = [];
    const factories = [];
    const original = new Error(fail);
    const hit = step => {
        events.push(step);
        if (step === fail) throw original;
    };
    class Factory {
        constructor() {
            this.ids = new Map();
            factories.push(this);
        }
        connect(name, handler) {
            hit(`connect:${name}`);
            this.ids.set(name, handler);
            return name;
        }
        disconnect(id) {
            if (!this.ids.delete(id)) throw new Error('double disconnect');
            events.push(`disconnect:${id}`);
        }
    }
    class Service { select() {} destroy() { hit('service'); } }
    class Window {
        add_css_class() {}
        connect(_name, fn) { this.close = fn; }
        present() { hit('present'); }
        destroy() { hit('window'); }
    }
    const part = (start, end) => pickerSrc.slice(pickerSrc.indexOf(start), pickerSrc.indexOf(end, pickerSrc.indexOf(start)));
    const Picker = new Function('Gtk', 'Gio', 'Adw', 'hit', 'Service', `
        const prepare = () => {}, pickerApp = {}, pickerSettings = () => ({get_boolean: () => false, get_string: () => ''});
        const VIEW_KEYS = [], loadState = () => ({}), History = class {}, CANCELLED = 1;
        const NautilusPrefs = Service, FolderCounts = Service, pathFromBytes = x => x;
        const startFolder = () => '/', isDirectoryPath = () => true;
        const logError = () => hit('logged');
        ${part('class Picker {', '    _toTop() {')}
        ${part('    destroy(', '    _saveChoices() {')}
        ${part('    _factory(build, update)', '    _column(id,')}
        _buildFilters() {}
        _buildModel() { this._dirList = {set_file: () => hit('dir')}; }
        _buildViews() {
            this._list = {set_model: () => hit('list')};
            this._gridBoxes = new Set(); this._listSizeLabels = new Set(); this._listModLabels = new Set();
            this._gridBoxes.add({set info(_value) { hit('cell'); }});
            this._factory();
            hit('views');
            this._grid = {set_model: () => hit('grid')};
            this._factory();
        }
        _buildLayout() { hit('layout'); this._sidebar = new Service(); }
        _buildActions() {} _connectKeys() {} _connectDrop() {}
        _navigate() { hit('navigate'); }
        _focusView() {}
        _saveChoices() { hit('save'); }
        }
        ${pickerSrc.slice(pickerSrc.indexOf('export function openPicker(')).replace('export ', '')}
        return openPicker;
    `)({SignalListItemFactory: Factory}, {ListStore: class {}, Cancellable: class {cancel() { hit('cancel'); }}},
        {Window}, hit, Service);
    const open = () => Picker({kind: 'OpenFile', parent: '', options: {}}, () => {});
    return {events, factories, original, open};
}

function portal(open, fail) {
    const events = [];
    let close;
    const serve = new Function('Gio', 'GLib', 'ensureUi', 'logError', `
        let activeDialogs = 0, gcTimerId = 0;
        const REQUEST_XML = '', CANCELLED = 1, FAILED = 2;
        const cancelIdleExit = () => {}, logRequest = () => {};
        const scheduleGc = () => GLib.record('gc');
        ${portalSrc.slice(portalSrc.indexOf('async function serve('), portalSrc.indexOf('const chooserObject ='))}
        return serve;
    `)({DBus: {session: {}}, DBusExportedObject: {wrapJSObject(_xml, obj) {
        close = obj.Close;
        return {export() {}, unexport() { record('unexport'); }};
    }}}, {Variant: class {}, record}, async () => open, () => events.push('logged'));
    function record(step) {
        events.push(step);
        if (fail === step) throw new Error(step);
    }
    return {events, close: () => close(), serve: () => serve('OpenFile', ['/fake', '', '', '', {}],
        {return_value() { record('reply'); }})};
}

export function run({assert, assertEqual}) {
    function detached(h) {
        assert(h.factories.length > 0, 'factory created');
        assert(h.factories.every(f => f.ids.size === 0), 'every setup/bind/unbind disconnected');
        const lastDisconnect = h.events.reduce((last, e, i) => e.startsWith('disconnect:') ? i : last, -1);
        for (const step of ['list', 'grid', 'dir', 'window']) {
            if (step === 'grid' && h.factories.length < 2) continue;
            assert(h.events.indexOf(step) > lastDisconnect, `${step} released after factory callbacks`);
            assertEqual(h.events.filter(e => e === step).length, 1, `${step} exactly once`);
        }
    }
    return [
        ...['views', 'layout', 'navigate', 'present', 'connect:unbind'].map(step =>
            [`unit: picker construction failure at ${step} unwinds the partial owner`, () => {
                const h = harness(step);
                let caught;
                try { h.open(); } catch (e) { caught = e; }
                assertEqual(caught, h.original, 'propagate the original failure');
                assert(!h.events.includes('save'), 'no preferences from a failed build');
                detached(h);
            }]),
        ...['', 'save', 'cancel', 'service', 'cell', 'list', 'grid'].map(step =>
            [`unit: picker close is idempotent even if ${step || 'nothing'} fails`, () => {
                const h = harness(step);
                const picker = h.open();
                try { picker.destroy(); } catch (e) { assertEqual(e, h.original); }
                picker.destroy();
                detached(h);
                assertEqual(h.events.filter(e => e === 'save').length, 1);
                assertEqual(h.events.filter(e => e === 'service').length, 3);
            }]),
        ...['unexport', 'reply'].map(step => [`unit: portal ${step} failure cannot strand a live picker`, async () => {
            const h = harness();
            const p = portal(h.open, step);
            await p.serve();
            try { p.close(); } catch (e) { assertEqual(e.message, step); }
            p.close();
            detached(h);
            assertEqual(p.events.filter(e => e === 'reply').length, 1, 'one invocation attempt');
            assertEqual(p.events.filter(e => e === 'gc').length, 1);
        }]),
        ['unit: portal close during UI initialization cannot open a late window', async () => {
            const p = portal(() => { throw new Error('must not open'); });
            const running = p.serve();
            p.close();
            await running;
            p.close();
            assertEqual(p.events.join(), 'unexport,reply,gc');
        }],
        ['unit: a synchronous reply before openPicker returns still destroys its picker once', async () => {
            const h = harness();
            const p = portal((_args, reply) => { const picker = h.open(); reply(1); return picker; });
            await p.serve();
            p.close();
            detached(h);
            assertEqual(p.events.join(), 'unexport,reply,gc');
        }],
    ];
}
