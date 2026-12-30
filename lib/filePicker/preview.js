// The pane on the right: picture or first lines, name and facts of one file.
import Gdk from 'gi://Gdk?version=4.0';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango';

import {enumerate, fileOf, isFolder} from './files.js';

Gio._promisify(GdkPixbuf.Pixbuf, 'new_from_stream_at_scale_async', 'new_from_stream_finish');
Gio._promisify(GdkPixbuf.Pixbuf, 'get_file_info_async', 'get_file_info_finish');

const MAX_IMAGE_BYTES = 80 * 1024 * 1024;
const TEXT_BYTES = 8192;

export class Preview {
    constructor(thumbnails, formatter = null) {
        this._thumbnails = thumbnails;
        this._formatter = formatter;
        this._cancellable = null;
        this.info = null;
        this.widget = new Gtk.Box({
            orientation: Gtk.Orientation.VERTICAL, spacing: 8, width_request: 240,
            margin_top: 10, margin_bottom: 10, margin_start: 10, margin_end: 10,
        });
        this._picture = new Gtk.Picture({
            content_fit: Gtk.ContentFit.SCALE_DOWN, height_request: 200, can_shrink: true,
        });
        this._icon = new Gtk.Image({pixel_size: 96, height_request: 200});
        this._name = new Gtk.Label({
            wrap: true, wrap_mode: Pango.WrapMode.WORD_CHAR, selectable: true,
            justify: Gtk.Justification.CENTER, css_classes: ['heading'], max_width_chars: 24,
        });
        this._details = new Gtk.Label({
            wrap: true, justify: Gtk.Justification.CENTER, css_classes: ['dim-label'],
        });
        this._text = new Gtk.TextView({
            editable: false, cursor_visible: false, monospace: true, can_focus: false,
        });
        this._text.add_css_class('preview-text');
        this._textScroll = new Gtk.ScrolledWindow({child: this._text, vexpand: true});
        this._actions = new Gtk.Box({
            spacing: 6, halign: Gtk.Align.CENTER, valign: Gtk.Align.END, vexpand: false,
            margin_top: 4, visible: false,
        });
        this._actions.append(new Gtk.Button({
            icon_name: 'edit-copy-symbolic', tooltip_text: 'Copy path (Ctrl+Shift+C)',
            css_classes: ['flat'], action_name: 'picker.copy-path',
        }));
        this._actions.append(new Gtk.Button({
            icon_name: 'folder-open-symbolic', tooltip_text: 'Show in Files',
            css_classes: ['flat'], action_name: 'picker.show-in-files',
        }));
        for (const child of [this._picture, this._icon, this._name, this._details,
            this._textScroll, this._actions])
            this.widget.append(child);
        this.show(null);
    }

    destroy() {
        this._cancellable?.cancel();
    }

    show(info) {
        this.info = info;
        this._cancellable?.cancel();
        this._cancellable = new Gio.Cancellable();
        this._picture.visible = false;
        this._picture.paintable = null;
        this._textScroll.visible = false;
        this._text.buffer.text = '';
        this._icon.visible = !!info;
        this._actions.visible = !!info;
        this._name.label = info?.get_display_name() ?? '';
        this._details.label = info ? '' : 'Select a file to preview it';
        if (!info)
            return;

        this._icon.gicon = info.get_icon();
        const type = info.get_content_type() ?? '';
        const modified = this._formatter
            ? this._formatter.formatDate(info, 'date_modified')
            : (info.get_modification_date_time()?.to_local().format('%F %H:%M') ?? '');
        const created = this._formatter ? this._formatter.formatDate(info, 'date_created') : '';
        const timeLines = [
            modified ? `Modified: ${modified}` : '',
            created && created !== modified ? `Created: ${created}` : '',
        ];
        const facts = isFolder(info)
            ? ['Folder', ...timeLines]
            : [Gio.content_type_get_description(type), GLib.format_size(info.get_size()), ...timeLines];
        this._details.label = facts.filter(Boolean).join('\n');
        this._load(info, type, facts, this._cancellable).catch(() => {
            // unreadable or cancelled: the icon and facts stay
        });
    }

    async _load(info, type, facts, cancellable) {
        const file = fileOf(info);
        if (isFolder(info)) {
            let folders = 0;
            let files = 0;
            await enumerate(file, cancellable, infos => {
                for (const child of infos) {
                    if (isFolder(child))
                        folders++;
                    else
                        files++;
                }
                return folders + files >= 1000;
            }, 'standard::name,standard::type');
            if (!cancellable.is_cancelled()) {
                const total = folders + files;
                let summary;
                if (total >= 1000) {
                    summary = '1000+ items';
                } else if (total === 0) {
                    summary = 'Empty folder';
                } else {
                    const parts = [];
                    if (folders)
                        parts.push(`${folders} folder${folders === 1 ? '' : 's'}`);
                    if (files)
                        parts.push(`${files} file${files === 1 ? '' : 's'}`);
                    summary = parts.join(', ');
                }
                facts.push(summary);
                this._details.label = facts.filter(Boolean).join('\n');
            }
            return;
        }

        const thumbnail = info.get_attribute_byte_string('thumbnail::path');
        if (type.startsWith('image/') && info.get_size() < MAX_IMAGE_BYTES) {
            const stream = await file.read_async(GLib.PRIORITY_LOW, cancellable);
            const pixbuf = await GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
                stream, 440, 400, true, cancellable);
            stream.close(null);
            if (cancellable.is_cancelled())
                return;
            this._showPicture(Gdk.Texture.new_for_pixbuf(pixbuf));
            const [format, width, height] = await GdkPixbuf.Pixbuf.get_file_info_async(
                file.get_path(), cancellable);
            if (format && !cancellable.is_cancelled()) {
                facts.push(`${width} × ${height}`);
                this._details.label = facts.filter(Boolean).join('\n');
            }
        } else if (thumbnail) {
            this._showPicture(Gdk.Texture.new_from_filename(thumbnail));
        } else if (!Gio.content_type_is_a(type, 'text/plain')) {
            if (!this._thumbnails)
                return;
            // Video, PDF and the like: whatever a thumbnailer makes of it.
            const path = await this._thumbnails.request(info);
            if (path && !cancellable.is_cancelled())
                this._showPicture(Gdk.Texture.new_from_filename(path));
        } else {
            const stream = await file.read_async(GLib.PRIORITY_LOW, cancellable);
            const bytes = await stream.read_bytes_async(TEXT_BYTES, GLib.PRIORITY_LOW, cancellable);
            stream.close(null);
            if (cancellable.is_cancelled())
                return;
            this._text.buffer.text = new TextDecoder().decode(bytes.toArray()).replace(/\0/g, '');
            this._textScroll.visible = true;
            this._icon.visible = false;
        }
    }

    _showPicture(texture) {
        this._picture.paintable = texture;
        this._picture.visible = true;
        this._icon.visible = false;
    }
}
