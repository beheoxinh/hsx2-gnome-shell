/* DING: Desktop Icons New Generation for GNOME Shell
 *
 * Copyright (C) 2019 Sergio Costas (rastersoft@gmail.com)
 * Based on code original (C) Carlos Soriano
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, version 3 of the License.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 */
/* exported DesktopGrid */
'use strict';
const Gtk = imports.gi.Gtk;
const Gdk = imports.gi.Gdk;

const Prefs = imports.preferences;
const Enums = imports.enums;
const DesktopIconsUtil = imports.desktopIconsUtil;
const SignalManager = imports.signalManager;
const OrderedPlacement = imports.orderedPlacement;
const RowLayout = imports.rowLayout;

const Gettext = imports.gettext.domain('ding');

const _ = Gettext.gettext;


var elementSpacing = 2;
// border and padding on both sides of an icon, see .file-item
const ITEM_FRAME = 10;

var DesktopGrid = class extends SignalManager.SignalManager {
    constructor(desktopManager, desktopName, desktopDescription, asDesktop) {
        super();
        this._signalIds = [];
        this._destroying = false;
        this._desktopManager = desktopManager;
        this._desktopName = desktopName;
        this._asDesktop = asDesktop;
        this._desktopDescription = desktopDescription;
        this.updateWindowGeometry();
        this.updateUnscaledHeightWidthMargins();
        this.createGrids();

        this._window = new Gtk.ApplicationWindow({ application: desktopManager.mainApp, 'title': desktopName });
        this._windowContext = this._window.get_style_context();
        if (this._asDesktop) {
            this._window.set_decorated(false);
            this._window.set_deletable(false);
            // For Wayland Transparent background, but only if this instance is working as desktop
            this._windowContext.add_class('desktopwindow');
            // If we are under X11, Transparent background and everything else from here as well
            if (this._desktopManager.using_X11) {
                let screen = this._window.get_screen();
                let visual = screen.get_rgba_visual();
                if (visual && screen.is_composited()) {
                    this._window.set_visual(visual);
                } else {
                    print('Unable to set Transparency under X11!');
                }
                this._window.set_type_hint(Gdk.WindowTypeHint.DESKTOP);
                this._window.stick();
                this._window.move(this._x / this._size_divisor, this._y / this._size_divisor);
            } else { // Wayland
                this._window.maximize();
            }
        } else {
            // Opaque black test window
            this._windowContext.add_class('testwindow');
        }
        this._window.set_resizable(false);
        this.connectSignal(this._window, 'delete-event', () => {
            if (this._destroying) {
                return false;
            }
            if (this._asDesktop) {
                // Do not destroy window when closing if the instance is working as desktop
                return true;
            } else {
                // Exit if this instance is working as an stand-alone window
                return false;
            }
        });

        this._eventBox = new Gtk.EventBox({ visible: true });
        this.sizeEventBox();
        this._window.add(this._eventBox);
        this._container = new Gtk.Fixed();
        this._eventBox.add(this._container);
        this.gridGlobalRectangle = new Gdk.Rectangle();
        this.setDropDestination(this._eventBox);

        this._selectedList = null;
        this.connectSignal(this._container, 'draw', (widget, cr) => {
            this._doDrawRubberBand(cr);
            cr.$dispose();
        });

        this.setGridStatus();
        this._window.set_default_size(this._windowWidth, this._windowHeight);
        this._window.set_size_request(this._windowWidth, this._windowHeight);
        this._window.resize(this._windowWidth, this._windowHeight);
        this._window.show_all();
        this._window.set_size_request(this._windowWidth, this._windowHeight);
        this._window.resize(this._windowWidth, this._windowHeight);

        this._eventBox.add_events(Gdk.EventMask.BUTTON_MOTION_MASK |
            Gdk.EventMask.BUTTON_PRESS_MASK |
            Gdk.EventMask.BUTTON_RELEASE_MASK |
            Gdk.EventMask.KEY_RELEASE_MASK);
        this.connectSignal(this._eventBox, 'button-press-event', (actor, event) => {
            let [a, x, y] = event.get_coords();
            [x, y] = this.coordinatesLocalToGlobal(x, y);
            this._desktopManager.onPressButton(x, y, event, this);
            return false;
        });
        this.connectSignal(this._eventBox, 'motion-notify-event', (actor, event) => {
            let [a, x, y] = event.get_coords();
            [x, y] = this.coordinatesLocalToGlobal(x, y);
            this._desktopManager.onMotion(x, y);
        });
        this.connectSignal(this._eventBox, 'button-release-event', (actor, event) => {
            this._desktopManager.onReleaseButton(this);
        });

        this.connectSignal(this._window, 'key-press-event', (window, event) => {
            this._desktopManager.onKeyPress(window, event, this);
        });
        // key-release-event must be used for the arrow keys to avoid conflicts
        // with assistive technologies.
        this.connectSignal(this._window, 'key-release-event', (actor, event) => {
            this._desktopManager.onKeyRelease(event, this);
        });
        this.updateGridRectangle();
    }

    updateGridDescription(desktopDescription) {
        this._desktopDescription = desktopDescription;
    }

    updateWindowGeometry() {
        this._zoom = this._desktopDescription.scaleFactor;
        // GNOME Wayland constraint solver requires the desktop window to fit inside the work area.
        // Instead of forcing the window to cover the full monitor (which causes Mutter to push it around),
        // we position and size the window exactly to the usable area (excluding panels/topbars).
        this._x = this._desktopDescription.x + this._desktopDescription.marginLeft;
        this._y = this._desktopDescription.y + this._desktopDescription.marginTop;
        this._monitor = this._desktopDescription.monitorIndex;
        this._size_divisor = this._zoom;
        if (this._asDesktop && this._desktopManager.using_X11) {
            this._size_divisor = this._zoom;
        }
        this._windowWidth = Math.floor((this._desktopDescription.width - this._desktopDescription.marginLeft - this._desktopDescription.marginRight) / this._size_divisor);
        this._windowHeight = Math.floor((this._desktopDescription.height - this._desktopDescription.marginTop - this._desktopDescription.marginBottom) / this._size_divisor);
    }

    resizeWindow() {
        this.updateWindowGeometry();
        this._desktopName = `@!${this._x},${this._y};BDHF`;
        if (this._desktopManager.using_X11) {
            this._window.move(this._x / this._size_divisor, this._y / this._size_divisor);
        }
        this._window.set_title(this._desktopName);
        this._window.set_size_request(this._windowWidth, this._windowHeight);
        this._window.resize(this._windowWidth, this._windowHeight);
    }

    updateUnscaledHeightWidthMargins() {
        this._marginTop = this._desktopDescription.marginTop; // Use the value GNOME Shell reports for the work area instead of hardcoding 36
        this._marginBottom = this._desktopDescription.marginBottom;
        this._marginLeft = this._desktopDescription.marginLeft;
        this._marginRight = this._desktopDescription.marginRight;
        this._width = this._desktopDescription.width - this._marginLeft - this._marginRight;
        this._height = this._desktopDescription.height - this._marginTop - this._marginBottom;
    }

    createGrids() {
        this._width = Math.floor(this._width / this._size_divisor);
        this._height = Math.floor(this._height / this._size_divisor);
        this._marginTop = Math.floor(this._marginTop / this._size_divisor);
        this._marginBottom = Math.floor(this._marginBottom / this._size_divisor);
        this._marginLeft = Math.floor(this._marginLeft / this._size_divisor);
        this._marginRight = Math.floor(this._marginRight / this._size_divisor);
        [this._maxColumns, this._maxRows] = this.countCells(this._desktopManager.captions.getCellSize());
        this._elementWidth = Math.floor(this._width / this._maxColumns);
        this._elementHeight = Math.floor(this._height / this._maxRows);
        // how many icons there is room for, whatever their names
        this._capacity = this._maxColumns * this._maxRows;
        this._createRows();
    }

    /* With captions a row is as high as its tallest icon, as in Nautilus: the
     * grid then has as many rows as there is room for when all names are short.
     * Without them all cells are alike. */
    _createRows() {
        const captions = this._desktopManager.captions;
        this._variableRows = captions.shown;
        if (!this._variableRows)
            return;
        const lines = captions.getLineHeights();
        // beside its icon and texts: the margin below the name, and the room
        // between two rows as in countCells()
        this._belowName = lines.captions;
        this._leastRow = Prefs.get_icon_size() + lines.name + elementSpacing + lines.captions + 4 * elementSpacing;
        this._mostRow = captions.getCellSize()[1] + 4 * elementSpacing;
        // the frame of an icon hangs below its row: room for that at the edge
        this._rowsHeight = this._height - 4 * elementSpacing;
        this._maxRows = Math.max(this._maxRows, Math.floor(this._rowsHeight / this._leastRow));
        this._setRowHeights(new Array(this._maxRows).fill(this._leastRow));
    }

    /* `heights` are counted from the start corner, rows from the top */
    _setRowHeights(heights) {
        const fromBottom = Prefs.get_start_corner()[1];
        this._rowTops = new Array(heights.length);
        this._rowSizes = new Array(heights.length);
        let offset = 0;
        heights.forEach((size, i) => {
            const row = fromBottom ? heights.length - 1 - i : i;
            this._rowTops[row] = fromBottom ? this._rowsHeight - offset - size : offset;
            this._rowSizes[row] = size;
            offset += size;
        });
    }

    _rowTop(row) {
        return this._variableRows ? this._rowTops[row] : Math.floor(this._height * row / this._maxRows);
    }

    _rowHeight(row) {
        return this._variableRows ? this._rowSizes[row] : this._elementHeight;
    }

    /* The row at this height inside the grid, the nearest one outside of it */
    _rowAt(y) {
        if (!this._variableRows)
            return DesktopIconsUtil.clamp(Math.floor(y / this._elementHeight), 0, this._maxRows - 1);
        const row = this._rowTops.findIndex((top, i) => y >= top && y < top + this._rowSizes[i]);
        if (row >= 0)
            return row;
        return y < this._rowTops[0] ? 0 : this._maxRows - 1;
    }

    /* The top left corner of the cell at this point inside the grid */
    _cellOrigin(x, y) {
        const originX = this._elementWidth * Math.floor(x / this._elementWidth);
        if (!this._variableRows)
            return [originX, this._elementHeight * Math.floor(y / this._elementHeight)];
        return [originX, this._rowTop(this._rowAt(y))];
    }

    get variableRows() {
        return this._variableRows;
    }

    /* [column, row] of an icon on this grid, null if it is not here */
    cellOf(fileItem) {
        const entry = this._fileItems[fileItem.uri];
        return entry && entry[2] === fileItem ? [entry[0], entry[1]] : null;
    }

    /* The cell of an icon as it is saved: counted from the right or from the
     * bottom, as negative numbers, when the icons start there */
    cellCodeOf(fileItem) {
        const cell = this.cellOf(fileItem);
        if (!cell)
            return [];
        const [right, bottom] = Prefs.get_start_corner();
        return [right ? cell[0] - this._maxColumns : cell[0], bottom ? cell[1] - this._maxRows : cell[1]];
    }

    /* The middle of the cell that is `columns` and `rows` away from the one at
     * this point of the screen */
    pointOfCellFrom(x, y, columns, rows) {
        const [localX, localY] = this.coordinatesGlobalToLocal(x, y);
        let [column, row] = this._getGridCoordinates(localX, localY);
        column = DesktopIconsUtil.clamp(column + columns, 0, this._maxColumns - 1);
        row = DesktopIconsUtil.clamp(row + rows, 0, this._maxRows - 1);
        return this.coordinatesLocalToGlobal(
            Math.floor(this._width * column / this._maxColumns) + Math.floor(this._elementWidth / 2),
            this._rowTop(row) + Math.floor(this._rowHeight(row) / 2));
    }

    /* How many columns and rows of cells of at least this size there would be */
    countCells([width, height]) {
        return [
            Math.max(1, Math.floor(this._width / (width + 4 * elementSpacing))),
            Math.max(1, Math.floor(this._height / (height + 4 * elementSpacing))),
        ];
    }

    get freeCells() {
        return this._freeCells;
    }

    containsPoint(x, y) {
        return this._coordinatesBelongToThisGrid(x, y);
    }

    updateGridRectangle() {
        this.gridGlobalRectangle.x = this._x;
        this.gridGlobalRectangle.y = this._y;
        this.gridGlobalRectangle.width = this._width;
        this.gridGlobalRectangle.height = this._height;
    }

    sizeEventBox() {
        this._eventBox.margin_top = 0;
        this._eventBox.margin_bottom = 0;
        const leftToRight =
            this._eventBox.get_direction() === Gtk.TextDirection.LTR;
        if (leftToRight) {
            this._eventBox.margin_start = 0;
            this._eventBox.margin_end = 0;
        } else {
            this._eventBox.margin_start = 0;
            this._eventBox.margin_end = 0;
        }
    }

    setGridStatus() {
        this._fileItems = {};
        this._emptyGridStatus();
    }

    _emptyGridStatus() {
        const total = this._maxRows * this._maxColumns;
        this._gridStatus = new Array(total).fill(false);
        this._freeCells = this._capacity;
    }

    resizeGrid() {
        this.updateUnscaledHeightWidthMargins();
        this.createGrids();
        this.updateGridRectangle();
        this.sizeEventBox();
        this.setGridStatus();
    }

    destroy() {
        this._destroying = true;
        this.disconnectAllSignals();
        this._window.destroy();
    }

    setDropDestination(dropDestination) {
        dropDestination.drag_dest_set(Gtk.DestDefaults.MOTION | Gtk.DestDefaults.DROP, null, Gdk.DragAction.MOVE | Gdk.DragAction.COPY | Gdk.DragAction.DEFAULT);
        let targets = new Gtk.TargetList(null);
        targets.add(Gdk.atom_intern('x-special/ding-icon-list', false), Gtk.TargetFlags.SAME_APP,
            Enums.DndTargetInfo.DING_ICON_LIST);
        targets.add(Gdk.atom_intern('x-special/gnome-icon-list', false), 0,
            Enums.DndTargetInfo.GNOME_ICON_LIST);
        targets.add(Gdk.atom_intern('text/uri-list', false), 0,
            Enums.DndTargetInfo.URI_LIST);
        targets.add(Gdk.atom_intern('text/plain', false), 0,
            Enums.DndTargetInfo.TEXT_PLAIN);
        dropDestination.drag_dest_set_target_list(targets);
        targets = undefined; // to avoid memory leaks
        this.connectSignal(dropDestination, 'drag-motion', (widget, context, x, y, time) => {
            this.receiveMotion(x, y);

            if (DesktopIconsUtil.getModifiersInDnD(context, Gdk.ModifierType.CONTROL_MASK)) {
                Gdk.drag_status(context, Gdk.DragAction.COPY, time);
            } else {
                Gdk.drag_status(context, Gdk.DragAction.MOVE, time);
            }
        });
        this.connectSignal(this._eventBox, 'drag-leave', (widget, context, time) => {
            this.receiveLeave();
        });
        this.connectSignal(dropDestination, 'drag-data-received', (widget, context, x, y, selection, info, time) => {
            const forceCopy = context.get_selected_action() === Gdk.DragAction.COPY;
            this.receiveDrop(context, x, y, selection, info, false, forceCopy);
        });
    }

    receiveLeave() {
        this._desktopManager.onDragLeave();
    }

    receiveMotion(x, y, global) {
        if (!global) {
            [x, y] = this.coordinatesLocalToGlobal(...this._cellOrigin(x, y));
        }
        this._desktopManager.onDragMotion(x, y);
    }

    receiveDrop(context, x, y, selection, info, forceLocal, forceCopy) {
        if (!forceLocal) {
            [x, y] = this.coordinatesLocalToGlobal(...this._cellOrigin(x, y));
        }
        this._desktopManager.onDragDataReceived(context, x, y, selection, info, forceLocal, forceCopy);
        this._window.queue_draw();
    }

    highLightGridAt(x, y) {
        let selected = this.getGridAt(x, y, false);
        this._selectedList = [selected];
        this._window.queue_draw();
    }

    unHighLightGrids() {
        this._selectedList = null;
        this._window.queue_draw();
    }

    _getGridCoordinates(x, y) {
        const placeX = DesktopIconsUtil.clamp(Math.floor(x / this._elementWidth), 0, this._maxColumns - 1);
        return [placeX, this._rowAt(y)];
    }

    gridInUse(x, y) {
        let [placeX, placeY] = this._getGridCoordinates(x, y);
        return !this._isEmptyAt(placeX, placeY);
    }

    getGridLocalCoordinates(x, y) {
        let [column, row] = this._getGridCoordinates(x, y);
        let localX = Math.floor(this._width * column / this._maxColumns);
        return [localX, this._rowTop(row)];
    }

    _fileAt(x, y) {
        let [placeX, placeY] = this._getGridCoordinates(x, y);
        return this._gridStatus[placeY * this._maxColumns + placeX];
    }

    refreshDrag(selectedList, ox, oy) {
        if (selectedList === null) {
            this._selectedList = null;
            this._window.queue_draw();
            return;
        }
        let newSelectedList = [];
        for (let [x, y, cells] of selectedList) {
            let r;
            if (this._variableRows && cells) {
                // as many cells away as among the icons being dragged
                r = this._coordinatesBelongToThisGrid(ox, oy)
                    ? this.getGridAt(...this.pointOfCellFrom(ox, oy, ...cells)) : null;
            } else {
                x += this._elementWidth / 2;
                y += (this._variableRows ? this._leastRow : this._elementHeight) / 2;
                x += ox;
                y += oy;
                r = this.getGridAt(x, y);
            }
            if (r && !isNaN(r[0]) && !isNaN(r[1]) && (!this.gridInUse(r[0], r[1]) || this._fileAt(r[0], r[1]).isSelected)) {
                newSelectedList.push(r);
            }
        }
        if (newSelectedList.length == 0) {
            if (this._selectedList !== null) {
                this._selectedList = null;
                this._window.queue_draw();
            }
            return;
        }
        if (this._selectedList !== null) {
            if ((newSelectedList[0][0] == this._selectedList[0][0]) && (newSelectedList[0][1] == this._selectedList[0][1])) {
                return;
            }
        }
        this._selectedList = newSelectedList;
        this._window.queue_draw();
    }

    queue_draw() {
        this._window.queue_draw();
    }

    // hsx2: góc vuông — khung chọn vùng và ô thả icon là hình chữ nhật thường
    _squareRectangle(cr, x, y, width, height) {
        cr.newPath();
        cr.rectangle(x, y, width, height);
    }

    _doDrawRubberBand(cr) {
        if (this._desktopManager.rubberBand && this._desktopManager.selectionRectangle) {
            if (!this.gridGlobalRectangle.intersect(this._desktopManager.selectionRectangle)[0]) {
                return;
            }
            let [xInit, yInit] = this.coordinatesGlobalToLocal(this._desktopManager.x1, this._desktopManager.y1);
            let [xFin, yFin] = this.coordinatesGlobalToLocal(this._desktopManager.x2, this._desktopManager.y2);

            this._squareRectangle(cr, xInit + 0.5, yInit + 0.5, xFin - xInit, yFin - yInit);
            Gdk.cairo_set_source_rgba(cr, new Gdk.RGBA({
                red: this._desktopManager.selectColor.red,
                green: this._desktopManager.selectColor.green,
                blue: this._desktopManager.selectColor.blue,
                alpha: 0.2,
            })
            );
            cr.fill();
            cr.setLineWidth(1);
            this._squareRectangle(cr, xInit + 0.5, yInit + 0.5, xFin - xInit, yFin - yInit);
            Gdk.cairo_set_source_rgba(cr, new Gdk.RGBA({
                red: this._desktopManager.selectColor.red,
                green: this._desktopManager.selectColor.green,
                blue: this._desktopManager.selectColor.blue,
                alpha: 0.8,
            })
            );
            cr.stroke();
        }
        if (this._desktopManager.showDropPlace && (this._selectedList !== null)) {
            for (let [x, y] of this._selectedList) {
                const height = this._rowHeight(this._rowAt(y));
                this._squareRectangle(cr, x + 0.5, y + 0.5, this._elementWidth, height);
                // a copy: writing alpha on the shared selectColor left it at
                // 1.0 for every other user of that colour
                let color = this._desktopManager.selectColor.copy();
                color.alpha = 0.4;
                Gdk.cairo_set_source_rgba(cr, color);
                cr.fill();
                cr.setLineWidth(0.5);
                this._squareRectangle(cr, x + 0.5, y + 0.5, this._elementWidth, height);
                color.alpha = 1.0;
                Gdk.cairo_set_source_rgba(cr, color);
                cr.stroke();
            }
        }
    }

    getDistance(x, y) {
        /**
         * Checks if these coordinates belong to this grid.
         *
         * @returns -1 if there is no free space for new icons;
         *          0 if the coordinates are inside this grid;
         *          or the distance to the middle point, if none of the previous
         */

        if (this._freeCells <= 0) {
            return -1;
        }
        if (this._coordinatesBelongToThisGrid(x, y)) {
            return 0;
        }
        return Math.pow(x - (this._x + this._windowWidth * this._zoom / 2), 2) + Math.pow(y - (this._y + this._windowHeight * this._zoom / 2), 2);
    }

    coordinatesGlobalToLocal(X, Y, widget = null) {
        X -= this._x;
        Y -= this._y;
        if (!widget) {
            widget = this._eventBox;
        }
        let [belong, x, y] = this._window.translate_coordinates(widget, X, Y);
        return [x, y];
    }

    coordinatesLocalToGlobal(x, y, widget = null) {
        if (!widget) {
            widget = this._eventBox;
        }
        let [belongs, X, Y] = widget.translate_coordinates(this._window, x, y);
        return [X + this._x, Y + this._y];
    }

    _addFileItemTo(fileItem, column, row, coordinatesAction) {
        if (this._destroying) {
            return;
        }
        let localX = Math.floor(this._width * column / this._maxColumns);
        let localY = this._rowTop(row);
        this._container.put(fileItem.container, localX + elementSpacing, localY + elementSpacing);
        this._setGridUse(column, row, fileItem);
        const flows = coordinatesAction == Enums.StoredCoordinates.ASSIGN;
        const entry = [column, row, fileItem, flows, false];
        this._fileItems[fileItem.uri] = entry;
        const [x, y] = this._setItemPlace(fileItem, column, row);
        /* If this file is new in the Desktop and hasn't yet
         * fixed coordinates, store the new possition to ensure
         * that the next time it will be shown in the same possition.
         * Also store the new possition if it has been moved by the user,
         * and not triggered by a screen change.
         */
        if ((fileItem.savedCoordinates == null) || (coordinatesAction == Enums.StoredCoordinates.OVERWRITE)) {
            // rows of their own height are only known with all icons placed
            if (this._variableRows)
                entry[4] = true;
            else
                fileItem.savedCoordinates = [x, y];
        }
    }

    /* Tells an icon where its cell is, and returns that place on the screen */
    _setItemPlace(fileItem, column, row) {
        const [x, y] = this.coordinatesLocalToGlobal(
            Math.floor(this._width * column / this._maxColumns) + elementSpacing,
            this._rowTop(row) + elementSpacing);
        fileItem.setCoordinates(x,
            y,
            this._elementWidth - 2 * elementSpacing,
            this._rowHeight(row) - 2 * elementSpacing,
            elementSpacing,
            this,
            column / this._maxColumns);
        return [x, y];
    }

    /* Gives each row the height of its tallest icon and moves the icons there.
     * For after icons have been added or taken away. */
    layoutRows() {
        if (!this._variableRows || this._destroying)
            return;
        const entries = Object.values(this._fileItems);
        const [right, bottom] = Prefs.get_start_corner();
        const fromCorner = ([column, row]) => [
            right ? this._maxColumns - 1 - column : column,
            bottom ? this._maxRows - 1 - row : row,
        ];
        const nameWidth = this._elementWidth - 2 * elementSpacing - ITEM_FRAME;
        const icons = entries.map(entry => {
            const [column, row] = fromCorner(entry);
            const height = Prefs.get_icon_size() + entry[2].getNameHeight(nameWidth) +
                this._belowName + 4 * elementSpacing;
            return {column, row, flows: entry[3], height: Math.min(height, this._mostRow)};
        });
        const {cells, heights} = RowLayout.solve(icons, {
            columns: this._maxColumns,
            rows: this._maxRows,
            height: this._rowsHeight,
            emptyHeight: this._leastRow,
        });
        this._setRowHeights(heights);
        this._emptyGridStatus();
        entries.forEach((entry, i) => {
            const [column, row] = fromCorner(cells[i]);
            const fileItem = entry[2];
            entry[0] = column;
            entry[1] = row;
            // it has its cell now: it stays there when others leave
            entry[3] = false;
            this._setGridUse(column, row, fileItem);
            this._container.move(fileItem.container,
                Math.floor(this._width * column / this._maxColumns) + elementSpacing,
                this._rowTop(row) + elementSpacing);
            const [x, y] = this._setItemPlace(fileItem, column, row);
            if (entry[4]) {
                entry[4] = false;
                fileItem.savedCoordinates = [x, y];
            }
        });
        this._window.queue_draw();
    }

    removeItem(fileItem) {
        if (fileItem.uri in this._fileItems) {
            let [column, row, tmp] = this._fileItems[fileItem.uri];
            this._setGridUse(column, row, false);
            this._container.remove(fileItem.container);
            delete this._fileItems[fileItem.uri];
        }
    }

    addFileItemCloseTo(fileItem, x, y, coordinatesAction) {
        let addVolumesOpposite = Prefs.desktopSettings.get_boolean('add-volumes-opposite');
        let [column, row] = this._getEmptyPlaceClosestTo(x,
            y,
            coordinatesAction,
            fileItem.isDrive && addVolumesOpposite);
        this._addFileItemTo(fileItem, column, row, coordinatesAction);
    }

    /* Adds icons whose places may come from a grid with other cells, and keeps
     * them in the same order. There must be room for all of them. */
    addFileItemsInOrder(fileItems) {
        const cells = OrderedPlacement.placeInOrder(fileItems.map(fileItem => this._savedCellOf(fileItem)), {
            columns: this._maxColumns,
            rows: this._maxRows,
            cellWidth: 1,
            cellHeight: 1,
            corner: Prefs.get_start_corner(),
            isFree: (column, row) => this._isEmptyAt(column, row),
        });
        fileItems.forEach((fileItem, i) =>
            this._addFileItemTo(fileItem, ...cells[i], Enums.StoredCoordinates.PRESERVE));
    }

    /* The [column, row] an icon was saved at, on this grid */
    _savedCellOf(fileItem) {
        const count = [this._maxColumns, this._maxRows];
        const code = fileItem.savedCell;
        if (code)
            return code.map((value, i) => DesktopIconsUtil.clamp(value < 0 ? count[i] + value : value, 0, count[i] - 1));
        // Older places are pixels, counted in the cells of their time
        const captions = this._desktopManager.captions;
        let size = captions.getCellSize();
        if (fileItem.hasWideCaptionPlace)
            size = captions.getWideCellSize();
        else if (fileItem.hasCaptionCoordinates)
            size = captions.getFullCellSize();
        const [columns, rows] = this.countCells(size);
        const [x, y] = this.coordinatesGlobalToLocal(...fileItem.savedCoordinates);
        const column = Math.round(x / Math.floor(this._width / columns));
        let row = DesktopIconsUtil.clamp(Math.round(y / Math.floor(this._height / rows)), 0, rows - 1);
        // counted from the edge that the icons start at
        if (Prefs.get_start_corner()[1])
            row += this._maxRows - rows;
        return [
            DesktopIconsUtil.clamp(column, 0, this._maxColumns - 1),
            DesktopIconsUtil.clamp(row, 0, this._maxRows - 1),
        ];
    }

    _isEmptyAt(x, y) {
        return this._gridStatus[y * this._maxColumns + x] === false;
    }

    _setGridUse(x, y, inUse) {
        const idx = y * this._maxColumns + x;
        const val = inUse || false;
        const wasEmpty = this._gridStatus[idx] === false;
        const nowEmpty = val === false;
        if (wasEmpty && !nowEmpty)
            this._freeCells--;
        else if (!wasEmpty && nowEmpty)
            this._freeCells++;
        this._gridStatus[idx] = val;
    }

    getGridAt(x, y, globalCoordinates = false) {
        if (this._coordinatesBelongToThisGrid(x, y)) {
            [x, y] = this.coordinatesGlobalToLocal(x, y);
            if (globalCoordinates) {
                [x, y] = this.coordinatesLocalToGlobal(...this._cellOrigin(x, y));
                return [x, y];
            } else {
                return this.getGridLocalCoordinates(x, y);
            }
        } else {
            return null;
        }
    }

    _coordinatesBelongToThisGrid(X, Y) {
        let checkRectangle = new Gdk.Rectangle({ x: X, y: Y, width: 1, height: 1 });
        return this.gridGlobalRectangle.intersect(checkRectangle)[0];
    }

    _getEmptyPlaceClosestTo(x, y, coordinatesAction, reverseHorizontal) {
        [x, y] = this.coordinatesGlobalToLocal(x, y);
        let [placeX, placeY] = this._getGridCoordinates(x, y);

        let cornerInversion = Prefs.get_start_corner();
        if (reverseHorizontal) {
            cornerInversion[0] = !cornerInversion[0];
        }

        if (this._isEmptyAt(placeX, placeY) && (coordinatesAction != Enums.StoredCoordinates.ASSIGN)) {
            return [placeX, placeY];
        }
        let found = false;
        let resColumn = null;
        let resRow = null;
        let minDistance = Infinity;
        let column, row;
        for (let tmpColumn = 0; tmpColumn < this._maxColumns; tmpColumn++) {
            if (cornerInversion[0]) {
                column = this._maxColumns - tmpColumn - 1;
            } else {
                column = tmpColumn;
            }
            for (let tmpRow = 0; tmpRow < this._maxRows; tmpRow++) {
                if (cornerInversion[1]) {
                    row = this._maxRows - tmpRow - 1;
                } else {
                    row = tmpRow;
                }
                if (!this._isEmptyAt(column, row)) {
                    continue;
                }

                let proposedX = column * this._elementWidth;
                let proposedY = this._variableRows ? this._rowTop(row) : row * this._elementHeight;
                if (coordinatesAction == Enums.StoredCoordinates.ASSIGN) {
                    return [column, row];
                }
                let distance = DesktopIconsUtil.distanceBetweenPoints(proposedX, proposedY, x, y);
                if (distance < minDistance) {
                    found = true;
                    minDistance = distance;
                    resColumn = column;
                    resRow = row;
                }
            }
        }

        if (!found) {
            throw new Error('Not enough place at monitor');
        }

        return [resColumn, resRow];
    }
};
