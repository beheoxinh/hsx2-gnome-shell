// Pure-function tests of the glass popups: which actors are marked as tiles and
// cards, the inline style, and which pop-ups get glass (headless-safe).
import {offerGlass, offeredGlass, onGlassOffered} from '../lib/glassOffers.js';
import GLib from 'gi://GLib';

import {
    CHIP,
    dropChip,
    eachChipTarget,
    surfacesOf,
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
        get style_class() {
            return [...set].join(' ');
        },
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
        same(tintedStyle('width: 10px; ', colour, 100),
            tintedStyle('width: 10px', colour, 100), 'a trailing semicolon');
    }],
    ['every popup menu is glass, whoever made it', () => {
        const menu = {box: actor('popup-menu-content'), _boxPointer: {}};
        menu.actor = {_delegate: menu};
        const [found, ...rest] = surfacesOf(menu.actor);
        same([found.box === menu.box, found.menu === menu, rest.length], [true, true, 0], 'menu');
        same(surfacesOf({_delegate: menu}), [], 'not the menu\'s own actor');
        same(surfacesOf({_delegate: {box: actor()}}), [], 'no BoxPointer');
    }],
    ['so are the other pop-ups, wherever their painted widget sits', () => {
        const wrap = (...children) => ({get_children: () => children});
        const boxes = root => surfacesOf(root).map(s => s.box);
        const [osd, dialog, banner] = [actor('osd-window'), actor('modal-dialog'),
            actor('message notification-banner')];
        same(boxes(wrap(osd))[0] === osd, true, 'osd');
        same(boxes(wrap(wrap(dialog)))[0] === dialog, true, 'dialog');
        same(boxes(banner)[0] === banner, true, 'banner itself');
        const lists = [actor('workspace-switcher'), actor('workspace-switcher')];
        same(boxes(wrap(wrap(lists[0]), wrap(lists[1]))).length, 2, 'one per monitor');
        same(boxes(wrap(wrap(wrap(wrap(wrap(wrap(osd))))))), [], 'not arbitrarily deep');
        same(boxes(wrap(actor('popup-menu-content'))), [], 'a plain widget');
        const preview = {name: 'preview-menu'};
        same(surfacesOf({menu: preview}).map(s => s.later), [true], 'coloured on opening');
        const tip = actor('sm-tooltip-box');
        same(boxes({name: 'sm-tooltip-actor', first_child: tip})[0] === tip, true, 'tooltip');
        const folder = actor('app-folder-dialog');
        same(boxes(wrap(wrap(folder)))[0] === folder, true, 'app folder');
    }],
    ['a widget offered for glass is listed until it is destroyed', () => {
        let destroyed, heard = 0;
        const widget = {connect: (_signal, handler) => (destroyed = handler)};
        const stop = onGlassOffered(() => heard++);
        offerGlass(widget);
        same([heard, offeredGlass().includes(widget)], [1, true], 'offered');
        destroyed();
        same(offeredGlass().includes(widget), false, 'gone');
        stop();
        offerGlass({connect: () => {}});
        same(heard, 1, 'no longer listening');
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
