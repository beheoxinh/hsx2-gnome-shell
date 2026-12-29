# AppIndicator Support — Module Documentation

> **Vai trò:** Hiển thị AppIndicator (KStatusNotifierItem) và legacy tray icons từ ứng dụng Linux lên top bar.

---

## 1. Tổng quan

Module này cung cấp khả năng hiển thị các indicator icon từ ứng dụng (như Telegram, Discord, Slack, Steam, Dropbox) vào GNOME Shell top bar hoặc system tray area.

**Kế thừa từ:** `appindicatorsupport@rgcjonas.gmail.com`

### 1.1 Tính năng chính

- KStatusNotifierItem protocol (DBus `org.kde.StatusNotifierWatcher`)
- Legacy tray icons (XEmbed) cho ứng dụng cũ
- Custom icon handling (themes, brightness, saturation, contrast)
- Thay icon theo app (`custom-icons`) và ẩn tray icon không mong muốn (`hidden-icons`)
- Tray order: sắp xếp indicator vị trí
- Compact mode: ẩn label chỉ hiển thị icon
- Icon size control: từ 14px đến 48px

### 1.2 Module integration

- **Class:** `AppIndicatorExtension extends Extension`
- **Extension import pattern:** `import * as Extension` → `Extension.Extension`
- **SettingsManager:** Dùng `extension.getSettings()` pattern
- **No own UI:** Chỉ render indicator icons, không preferences page riêng

---

## 2. GSchema Keys

Schema: `org.gnome.shell.extensions.indicators-appindicator` (12 keys)

| Key | Type | Default | Mô tả |
|-----|------|---------|-------|
| `icon-size` | i | 14 | Icon size in pixels |
| `icon-opacity` | i | 255 | Icon opacity (0–255) |
| `icon-saturation` | d | 0.0 | Color saturation adjustment |
| `icon-brightness` | d | 0.0 | Brightness adjustment |
| `icon-contrast` | d | 0.0 | Contrast adjustment |
| `tray-order` | i | 1 | Display order in tray |
| `tray-pos` | s | 'right' | Tray position (left/right) |
| `legacy-tray-enabled` | b | true | Enable legacy XEmbed tray icons |
| `compact-mode-enabled` | b | false | Compact mode (icon only, no label) |
| `custom-icons` | a(sss) | [] | Rule thay icon: [indicator ID hoặc Title, icon, attention icon]. Nhận wildcard `*`. Thứ tự khớp: ID chính xác → Title chính xác → pattern trên ID → pattern trên Title. Icon là tên icon theme, đường dẫn tuyệt đối, `~/…` hoặc `file://…` |
| `custom-names` | a(ss) | [] | Tên tự đặt cho tray icon: [indicator ID hoặc Title, tên]. Khớp như `custom-icons`. Hiện trên tray fan và trang prefs |
| `tray-fan-show-names` | b | true | Hiện tên cạnh icon trong tray fan. Tắt: chỉ còn icon và chữ app tự gắn (ví dụ phần trăm) |
| `tray-hover-name` | b | true | Rê chuột vào tray icon trên thanh thì hiện tên (cùng tên với tray fan) |
| `hidden-icons` | as | [] | Tray icon bị ẩn khỏi top bar, khớp theo indicator ID, Title hoặc (legacy X11) window class. Nhận wildcard `*` |

---

## 3. Luồng nghiệp vụ

### 3.1 Startup flow

```
enable()
  → SettingsManager.initialize(this)  // lưu GSettings reference
  → Util.tryCleanupOldIndicators()
  → _maybeEnableAfterNameAvailabler()  // wait for name to appear
  → TrayIconsManager.initialize()
       ├── StatusNotifierWatcher (DBus)
       └── LegacyTrayManager (X11 fallback)
```

### 3.2 Indicator registration

```
App launches (e.g., Telegram)
  → app registers StatusNotifierItem on DBus
  → StatusNotifierWatcher receives org.freedesktop.DBus.NameOwnerChanged
  → TrayIconsManager creates AppIndicator instance
  → render icon in top bar tray area
  → on click: activate app or show menu
```

### 3.3 Legacy tray icons

```
X11 app creates tray window (XEmbed)
  → LegacyTrayManager detects via X11 events
  → Reparent into GNOME Shell St widget
  → Render in same tray area as SNI icons
```

---

## 4. Cấu hình mặc định

- Icon size: 14px
- Opacity: 255 (full)
- Saturation/brightness/contrast: 0 (no adjustment)
- Tray position: right
- Legacy tray: enabled
- Compact mode: disabled

---

## 5. Lưu ý kỹ thuật

- **Icon processing:** Dùng GdkPixbuf để xử lý custom icon data
- **Custom Icons (prefs):** Trang `preferences/customIconPage.js` đọc trực tiếp `RegisteredStatusNotifierItems` của watcher qua D-Bus phiên để liệt kê tray icon đang chạy (icon thật, Title, Indicator ID), tự cập nhật khi có `StatusNotifierItemRegistered/Unregistered`. Mỗi rule dùng icon picker dùng chung `lib/ui/iconPicker.js`. Logic khớp rule nằm ở `customIconMatch.js`, dùng chung cho shell và prefs. Tên và icon của một app sửa chung trong một popup (nút Customize/Edit, dòng ở nhóm Custom Names and Icons, hoặc nút +); Save mới ghi, cần ID và ít nhất tên hoặc icon
- **Custom icon tra trong theme mặc định:** Icon custom được tra trong theme hệ thống (+ thư mục `icons/` của extension), **không** dùng `IconThemePath` của app. Electron (Antigravity, VS Code…) gửi `IconThemePath` là thư mục tạm `/tmp/org.chromium.Chromium.*` chỉ chứa icon của chính nó; trước đây custom icon bị tra trong thư mục đó nên không bao giờ thấy và tray giữ icon gốc. Nếu icon custom không tồn tại (tên theme sai, file bị xoá), shell giữ icon của app và log một lần `custom icon '…' not found; keeping the app's icon`
- **ID trùng nhau (Tauri):** Mọi app Tauri đăng ký cùng Id `tray-icon tray app main-tray`, chỉ khác Title. Rule và mục ẩn tạo từ prefs tự dùng Title khi Id bị trùng (`ruleKeyFor`), nên mỗi app Tauri có rule riêng. Prefs gộp dòng theo cặp Id+Title nên không còn hiện trùng
- **Ẩn tray icon:** Trong `Tray Icons › Custom Icons`, mỗi dòng ở nhóm Running có nút con mắt để ẩn/hiện. Nhóm **Hidden Tray Icons** liệt kê các pattern đang ẩn, cho nhập tay ID/Title/pattern hoặc chọn từ icon đang chạy. Shell áp dụng ngay khi `hidden-icons` đổi (không cần restart). Icon ẩn vẫn đăng ký với watcher, chỉ không hiển thị
- **Áp dụng thay đổi code:** Trên Wayland, sửa code phía shell cần logout/login; thay đổi setting (`custom-icons`, `hidden-icons`) thì áp dụng ngay
- **DBus interface:** Implementation của `org.kde.StatusNotifierWatcher`
- **X11/Wayland:** Legacy tray chỉ hoạt động trên X11. Trên Wayland dùng SNI protocol
- **Import pattern:** Module dùng `import * as Extension` thay vì `import { Extension }` — duy nhất trong suite

---

## 6. References

- Dconf path: `/org/gnome/shell/extensions/indicators-appindicator/`
- Protocol: https://www.freedesktop.org/wiki/Specifications/StatusNotifierItem/
