const SIDES = ['left', 'center', 'right'];

/**
 * Where each menu goes on the top bar. `index` is the slot in its side of the
 * bar, counted from the left; on the left side Activities holds slot 0. A menu
 * without one ("Auto") follows the menu listed before it on the same side, the
 * first one taking slot 1.
 *
 * The result is in the order to insert the menus: ascending slots. The Shell
 * appends an indicator whose slot is past the end of the box, so inserting in
 * list order scrambled indexes like 2, 1 and reversed several "Auto" menus.
 *
 * @returns {{menu: object, id: number, side: string, slot: number}[]}
 *     id is the menu's position in the list
 */
export function menuSlots(menus) {
    const previous = {};
    const wanted = menus.map((menu, id) => {
        const side = SIDES.includes(menu.position) ? menu.position : 'left';
        const given = menu.index !== undefined && menu.index !== null &&
            Number.isInteger(+menu.index) && +menu.index >= 0;
        const index = given ? +menu.index : (previous[side] ?? 0) + 1;
        previous[side] = index;
        return {menu, id, side, index};
    });

    const taken = {};
    // sort() is stable: menus asking for the same slot keep their list order
    return wanted.sort((a, b) => a.index - b.index).map(({menu, id, side, index}) => {
        const slot = Math.max(index, (taken[side] ?? -1) + 1);
        taken[side] = slot;
        return {menu, id, side, slot};
    });
}
