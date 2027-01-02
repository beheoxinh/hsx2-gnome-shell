// Unit test: the caption under a selected app while searching in Alt-Tab, from
// the source text of the caption and the list provider; no Shell or Clutter.
import GLib from 'gi://GLib';

const SRC = 'modules/alienware-advanced-alt-tab@hsx2coder/src';
const code = file => new TextDecoder().decode(GLib.file_get_contents(`${SRC}/${file}`)[1])
    .replace(/^import[^;]*;$/gm, '').replace(/^export /gm, '');

const same = (a, b, msg) => {
    if (JSON.stringify(a) !== JSON.stringify(b))
        throw new Error(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
};

/** the caption's texts for an app with these details */
function captionFor(title, appDetails) {
    const ListProvider = new Function(`${code('listProvider.js')}\nreturn ListProvider;`)();
    const showTitleCaption = new Function('GObject', 'St', 'ListProvider',
        `${code('captionLabel.js')}\nreturn showTitleCaption;`)(
        {registerClass: (_meta, klass) => klass}, {BoxLayout: class {}}, ListProvider);
    const shown = [];
    showTitleCaption({
        _selectedIndex: 0,
        _items: [{titleLabel: {get_text: () => title}, _appDetails: appDetails}],
        _itemCaption: {update: ({text, description}) => shown.push(text, description)},
        emit() {},
    }, {CAPTIONS_SCALE: 1});
    return shown;
}

export default [
    // threw "this is undefined", and the caption of the last window stayed
    ['an app is captioned with its generic name and description', () => {
        same(captionFor('Files', {generic_name: 'File Manager', description: 'Access and organize files'}),
            ['Files', 'File Manager\nAccess and organize files'], 'both are new');
    }],
    ['details that only repeat the title are left out, whatever the accents', () => {
        same(captionFor('Trình duyệt Web', {generic_name: 'web', description: 'Duyệt Internet'}),
            ['Trình duyệt Web', 'Duyệt Internet'], 'generic name is in the title');
    }],
];
