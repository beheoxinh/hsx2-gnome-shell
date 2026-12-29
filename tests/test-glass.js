// Pure-function tests of the glass popups: which actors are marked as tiles and
// cards, the inline style, and which menus get glass (headless-safe).
import GLib from 'gi://GLib';

import {
    CHIP,
    dropChip,
    eachChipTarget,
    popupMenus,
    syncChip,
    tintedStyle,
} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/glass/logic.js';

const same = (a, b, msg) => {
    if (JSON.stringify(a) !== JSON.stringify(b))
        throw new Error(`${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
};

const actor = (classes = '', children = [], pseudo = '') => {
    const set = new Set(classes.split(' ').filter(Boolean));
    const self = {
        pseudo,
        has_style_class_name: c => set.has(c),
        has_style_pseudo_class: c => self.pseudo.split(' ').includes(c),
        add_style_class_name: c => set.add(c),
        remove_style_class_name: c => set.delete(c),
        get_children: () => children,
    };
    return self;
};

export default [
    ['tiles and cards are found at any depth, flat buttons are not', () => {
        const tile = actor('quick-toggle button');
        const card = actor('message', [actor('message-close-button icon-button')]);
        const mute = actor('icon-button flat');
        const label = actor('quick-toggle-title');
        const box = actor('popup-menu-content', [actor('', [tile, mute, label]), card]);
        const found = [];
        eachChipTarget(box, a => found.push(a));
        same(found.length, 2, 'count');
        same(found[0] === tile && found[1] === card, true, 'which');
    }],
    ['a checked toggle has no marker until it is switched off', () => {
        const tile = actor('quick-toggle', [], 'checked');
        syncChip(tile);
        same(tile.has_style_class_name(CHIP), false, 'checked');
        tile.pseudo = 'hover';
        syncChip(tile);
        same(tile.has_style_class_name(CHIP), true, 'off');
        tile.pseudo = 'checked hover';
        syncChip(tile);
        same(tile.has_style_class_name(CHIP), false, 'on again');
    }],
    ['a card under the top of a stack shows no words through it', () => {
        const card = actor('message');
        card.child = {opacity: 255};
        card.pseudo = 'second-in-stack';
        syncChip(card);
        same(card.child.opacity, 0, 'buried');
        card.pseudo = '';
        syncChip(card);
        same(card.child.opacity, 255, 'on top or unfolded');
        card.pseudo = 'lower-in-stack';
        syncChip(card);
        dropChip(card);
        same([card.child.opacity, card.has_style_class_name(CHIP)], [255, false], 'glass off');
    }],
    ['the tint keeps the theme colour and the style that was there', () => {
        const colour = {red: 20, green: 20, blue: 30};
        same(tintedStyle(null, colour, 60),
            'background-color: rgba(20, 20, 30, 0.6) !important;', 'alone');
        same(tintedStyle('width: 10px', colour, 100),
            'width: 10px; background-color: rgba(20, 20, 30, 1) !important;', 'after');
    }],
    ['every panel gives its menus once, half-built ones give none', () => {
        const menu = () => ({box: {}, _boxPointer: {}});
        const quick = menu(), date = menu(), dock = menu();
        const found = popupMenus([
            {quickSettings: {menu: quick}, dateMenu: {menu: date}},
            {quickSettings: {menu: quick}, dateMenu: {menu: dock}},
            {dateMenu: {menu: {box: {}}}},
            undefined,
        ], ['quickSettings', 'dateMenu']);
        same(found.size, 3, 'count');
        same([quick, date, dock].every(m => found.has(m)), true, 'which');
    }],
    ['every rule of the stylesheet is scoped to the marker', () => {
        const root = GLib.path_get_dirname(GLib.path_get_dirname(
            GLib.filename_from_uri(import.meta.url)[0]));
        const [, bytes] = GLib.file_get_contents(
            `${root}/modules/alienware-gnome-customizer-manager@hsx2coder/stylesheet.css`);
        const rules = new TextDecoder().decode(bytes).replace(/\/\*.*?\*\//gs, '');
        const selectors = [...rules.matchAll(/([^{}]+)\{/g)].map(m => m[1].trim());
        same(selectors.includes(`.${CHIP}`), true, 'base rule');
        same(selectors.filter(s => !s.includes(CHIP)), [], 'every rule is scoped');
    }],
];
