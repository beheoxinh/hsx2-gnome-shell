import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Adw from 'gi://Adw';
import { gettext } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import {createPathRow, expandPath, contractPath, JSON_FILTERS} from '../../../../../lib/ui/pathPicker.js';

export default class GeneralPreferencesPage extends Adw.PreferencesPage {
  static {
    GObject.registerClass({
      GTypeName: 'commandMenu2GeneralPrefs',
    }, this);
  }

  _init(params = {}) {
    const { menus, addMenu, removeMenu, moveMenu, showMenuEditor, refreshConfig, settings, imagesDir, ...args } = params;
    super._init(args);

    this._menus = menus;
    this._removeMenu = removeMenu;
    this._moveMenu = moveMenu;
    this._showMenuEditor = showMenuEditor;
    this._settings = settings;
    this._imagesDir = imagesDir;

    const group0 = new Adw.PreferencesGroup();
    const description = new Gtk.Label({
      label: gettext('Welcome to Command Menu 2! Use this app to create, remove and customize your menus - or try one of our templates.'),
      wrap: true
    });
    description.get_style_context().add_class('dim-label');
    group0.add(description);

    const group = new Adw.PreferencesGroup({
      title: gettext('Configuration File'),
      description: gettext('Menus are stored in this JSON file. Choosing an existing file loads its menus; a new file name saves the current menus there.'),
    });

    const editConfigButton = new Gtk.Button({
      icon_name: 'document-edit-symbolic',
      tooltip_text: gettext('Edit Manually in a Text Editor'),
      valign: Gtk.Align.CENTER,
      css_classes: ['flat'],
    });
    editConfigButton.connect("clicked", () => {
      const file = Gio.File.new_for_path(expandPath(this._settings.get_string('config-filepath')));
      const defaultTextApp = Gio.AppInfo.get_default_for_type('text/plain', false);
      try {
        if (defaultTextApp)
          defaultTextApp.launch([file], null);
        else
          Gio.AppInfo.launch_default_for_uri(file.get_uri(), null);
      } catch (e) {
        logError(e, 'command-menu: cannot open the configuration file');
      }
    });

    const refreshConfigBtn = new Gtk.Button({
      icon_name: 'view-refresh-symbolic',
      tooltip_text: gettext('Reload from the Configuration File'),
      valign: Gtk.Align.CENTER,
      css_classes: ['flat'],
    });
    refreshConfigBtn.connect('clicked', () => refreshConfig());

    const headerButtons = new Gtk.Box({ spacing: 4 });
    headerButtons.append(editConfigButton);
    headerButtons.append(refreshConfigBtn);
    group.set_header_suffix(headerButtons);

    const configRow = createPathRow({
      title: gettext('Location'),
      text: this._settings.get_string('config-filepath'),
      mode: 'save',
      filters: JSON_FILTERS,
      apply: true,
      clearable: false,
      onChanged: value => this._useConfigFile(value, refreshConfig, configRow),
    });
    group.add(configRow);

    const group3 = new Adw.PreferencesGroup({ title: gettext("Templates:") });
    const templates = [
      {
        name: "Simple Apps Menu",
        image: "icons/simplemenu.jpg",
        sourceFile: "examples/simplemenu.json",
        description: "Browser, files and terminal. That's it!",
      },
      {
        name: "Apple Menu",
        image: "icons/applemenu.jpg",
        sourceFile: "examples/applemenu.json",
        description: "An Apple-inspired menu... on Linux.",
      },
      {
        name: "Files Menu",
        image: "icons/filesmenu.jpg",
        sourceFile: "examples/filesmenu.json",
        description: "Access your important files/folders.",
      },
      {
        name: "Penguin Menu",
        image: "icons/penguinmenu.jpg",
        sourceFile: "examples/penguinmenu.json",
        description: "It has a penguin! And lots more.",
      },
      {
        name: "System Menu",
        image: "icons/systemmenu.jpg",
        sourceFile: "examples/systemmenu.json",
        description: "Some system utilities and settings.",
      },
    ];
    const templatesFlowBox = new Gtk.FlowBox({
      selection_mode: Gtk.SelectionMode.NONE,
      row_spacing: 6,
    });
    for (const template of templates) {
      const vbox = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 6,
        margin_bottom: 10
      });
      const imagePath = GLib.build_filenamev([this._imagesDir, template.image]);
      const img = Gtk.Image.new_from_file(imagePath);
      img.set_pixel_size(200);
      vbox.append(img);

      const label = new Gtk.Label({
        label: template.name,
        halign: Gtk.Align.CENTER,
      });
      label.add_css_class("heading");
      vbox.append(label);

      const descBox = new Gtk.Box({
        orientation: Gtk.Orientation.HORIZONTAL,
        halign: Gtk.Align.CENTER,
        hexpand: false,
        margin_top: 4,
      });
      const desc = new Gtk.Label({
        wrap: true,
        label: template.description || 'No description provided.',
        halign: Gtk.Align.CENTER,
      });
      desc.set_justify(Gtk.Justification.CENTER);
      desc.add_css_class("caption");
      descBox.set_size_request(180, -1);
      descBox.append(desc);
      vbox.append(descBox);

      const button = new Gtk.Button();
      button.set_child(vbox);
      button.set_tooltip_text(gettext("Apply this template"));
      button.connect("clicked", () => {
        const dialog = new Gtk.MessageDialog({
          modal: true,
          transient_for: this.get_root(),
          message_type: Gtk.MessageType.QUESTION,
          buttons: Gtk.ButtonsType.OK_CANCEL,
          text: gettext(`Add template "${template.name}" as a new menu?`),
        });
        dialog.connect("response", (d, response) => {
          if (response === Gtk.ResponseType.OK) {
            try {
              // _imagesDir is the module directory itself (metadata.dir)
              const templatePath = GLib.build_filenamev([this._imagesDir, template.sourceFile]);
              const [ok, contents] = GLib.file_get_contents(templatePath);
              if (!ok) throw new Error(`missing template: ${templatePath}`);
              const decoder = new TextDecoder();
              const json = JSON.parse(decoder.decode(contents));
              addMenu(json);
            } catch (e) {
              logError(e, `command-menu: template "${template.name}" unavailable`);
            }
          }
          d.destroy();
        });
        dialog.show();
      });
      templatesFlowBox.insert(button, -1);
    }
    group3.add(templatesFlowBox);

    this.add(group0);
    this.add(group);
    this.add(group3);
  }

  // Switch to another configuration file: an existing one is loaded as is,
  // a new one is created with the current menus. Never overwrites a file.
  _useConfigFile(value, refreshConfig, row) {
    const path = expandPath(value);
    if (!path || !GLib.path_is_absolute(path)) {
      row.add_css_class('error');
      return;
    }
    try {
      if (!GLib.file_test(path, GLib.FileTest.EXISTS)) {
        GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
        GLib.file_set_contents(path, JSON.stringify(this._menus, null, 2));
      }
    } catch (e) {
      logError(e, `command-menu: cannot create "${path}"`);
      row.add_css_class('error');
      return;
    }
    const stored = contractPath(path);
    row.text = stored;
    this._settings.set_string('config-filepath', stored);
    refreshConfig();
  }

  updateMenus() {
    // Menu list moved to Menu Context tab — no-op here
  }
}
