# Window Application Manager (AATWS + Windows FX) — Module Documentation

> **Vai trò:** Thay thế hoàn toàn Alt+Tab mặc định của GNOME Shell với khả năng tuỳ biến cao, type-to-search, filtering, sorting, workspace/monitor navigation. Kèm **Windows FX**: hiệu ứng khi mở, đóng, thu nhỏ, khôi phục, phóng to và di chuyển cửa sổ (mục 8).
>
> Tên trong phần cài đặt trước đây là *Window Switcher Control*. UUID, thư mục và schema cũ giữ nguyên.

---

## 1. Tổng quan

AATWS cung cấp một popup switcher hiện đại thay thế cho Alt+Tab, Alt+` và Super+Tab của GNOME. Hỗ trợ cả chế độ window-switching và app-switching, kèm theo tính năng tìm kiếm, lọc, hotkeys, workspace switching, và thumbnails.

**Kế thừa từ:** `advanced-alt-tab@G-dH.github.com`

### 1.1 Tính năng chính

- Window switcher (Alt+Tab) với preview thumbnails
- App switcher (Alt+`) với grid hiển thị window thuộc app
- Type-to-search: gõ tên window/app để lọc
- Workspace thumbnails
- Hotkeys: close, minimize, maximize, sticky, move-to-monitor, group-workspace
- Multi-monitor support
- Switcher themes (0=auto, 1=modern, 2=classic)
- `remember-input`: restore last input source per window
- Windows FX: hiệu ứng cửa sổ, bật/tắt và chọn kiểu riêng cho từng thao tác (mục 8)

### 1.2 Module integration

- **Class:** `AATWS extends Extension`
- **Imports:** Gio, GLib, Meta, Shell, GObject, altTab.js, layout.js
- **Module type:** headless (không panel widget, popup khi Alt+Tab)
- **Schema keys:** 108 keys (nhiều nhất trong tất cả modules)

---

## 2. GSchema Keys (subset quan trọng)

### 2.1 Activation modes

| Key | Type | Range | Default | Mô tả |
|-----|------|-------|---------|-------|
| `super-key-mode` | i | 0=Alt+Tab only, 1=Super enabled, 2=Super only | 1 | Super key activation |
| `enable-super` | b | true/false | false | Enable super key for switcher |
| `super-double-press-action` | i | 0=none, 1=launcher, 2=app-grid, 3=all | 1 | Double-press Super action |

### 2.2 Hot edges

| Key | Type | Default | Mô tả |
|-----|------|---------|-------|
| `hot-edge-position` | i | 0 | Screen edge (0=top, 1=bottom, 2=left, 3=right) |
| `hot-edge-fullscreen` | b | true | Enable in fullscreen |
| `hot-edge-mode` | i | 0 | 0=switcher, 1=dash, 2=none |
| `hot-edge-width` | i | 50 | Activation zone width (px) |
| `hot-edge-pressure` | i | 100 | Pressure threshold |

### 2.3 Popup layout

| Key | Type | Default | Mô tả |
|-----|------|---------|-------|
| `switcher-popup-position` | i | 2 | 0=panel, 1=center, 2=bottom-center, 3=pointer, 4=current window |
| `switcher-popup-monitor` | i | 3 | 0=active, 1=primary, 2=pointer, 3=current-window, 4=all |
| `show-dash` | i | 0 | 0=never, 1=always, 2=in-overview |
| `animation-time-factor` | i | 200% | Animation speed (%) |

### 2.4 Window filtering & sorting

| Key | Type | Default | Mô tả |
|-----|------|---------|-------|
| `win-switcher-popup-sorting` | i | 1 | 0=none, 1=app+ws, 2=ws+app, 3=monitor, 4=title |
| `win-switcher-popup-filter` | i | 1 | 0=none, 1=active-ws, 2=active-monitor, 3=combine |
| `win-switch-skip-minimized` | b | false | Skip minimized windows |
| `win-switch-include-modals` | b | true | Include modal dialogs |

### 2.5 Hotkeys (in-switcher)

| Key | Default | Mô tả |
|-----|---------|-------|
| `hotkey-close-quit` | 'W' | Close/quit window |
| `hotkey-search` | 'E' | Focus search/type-to-filter |
| `hotkey-sticky` | 'S' | Toggle sticky on all workspaces |
| `hotkey-fs-on-new-ws` | 'F' | Fullscreen on new workspace |
| `hotkey-group-ws` | 'G' | Move to new workspace / group |
| `hotkey-left/right/up/down` | H/L/J/K | Navigation keys |
| `hotkey-switcher-mode` | 'Z' | Toggle window/app switcher mode |

### 2.6 Multi-monitor

| Key | Type | Default | Mô tả |
|-----|------|---------|-------|
| `switcher-popup-monitor` | i | 3 | Monitor selection for popup |
| `hotkey-move-win-to-monitor` | 'X' | Move window to another monitor |

---

## 3. Luồng nghiệp vụ

### 3.1 Alt+Tab activation

```
User presses Alt+Tab
  → AATWS intercepts via Shell.ActionMode
  → Create popup window (switcher popup)
  → Query windows via Shell.WindowTracker
  → Apply filter: workspace, monitor, minimized, modals
  → Apply sort: group, order
  → Render: thumbnail + title + workspace indicator
  → User navigates: Tab/arrows/hotkeys/type-to-search
  → User releases Alt → activate selected window
```

### 3.2 Type-to-search

```
User types while popup is open
  → Filter windows by title
  → Realtime narrowing
  → Selected item follows filter results
  → ESC clears search → back to full list
```

---

## 4. Dependencies

- **GNOME Shell:** Alt+Tab interception qua `AltTab` module
- **Layout manager:** Switcher popup position phụ thuộc vào `layout.js`
- **Keybinding:** Ghi đè keybinding của GNOME mặc định

---

## 5. Cấu hình mặc định

- Super key mode: `1` (Super enabled alongside Alt+Tab)
- Switcher position: bottom-center
- Sorting: app + workspace
- Filter: active workspace only
- Animation time: 200%
- Popup timeout: 100ms
- Hotkeys: enabled với 20 shortcut keys
- Remember input: disabled

---

## 6. Lưu ý kỹ thuật

- **Hardcoded schema:** Không — dùng `this.getSettings()` từ metadata
- **Popup transparency:** Sử dụng Clutter shader effects
- **Multi-monitor connection:** Qua `LayoutManager.connect('monitors-changed')`
- **Workspace tracking:** Qua `WorkspaceManager` signals

---

## 7. References

- Dconf path: `/org/gnome/shell/extensions/advanced-alt-tab-window-switcher/`
- Schema ID: `org.gnome.shell.extensions.advanced-alt-tab-window-switcher`
- Windows FX: `org.gnome.shell.extensions.windows-fx`, path `/org/gnome/shell/extensions/windows-fx/`

---

## 8. Windows FX

Code ở `src/windowFx/`, không dùng chung gì với switcher: `extension.js` khởi động nó trong `try/catch` riêng. Mặc định **tắt** (`fx-enabled`).

### 8.1 Cấu hình

| Thành phần | Bật/tắt | Hiệu ứng (mặc định) | Thời lượng, ms (0 = tự động) |
|---|---|---|---|
| Mở | `fx-open` | `fx-open-effect` (zoom) | `fx-open-time` |
| Đóng | `fx-close` | `fx-close-effect` (zoom) | `fx-close-time` |
| Thu nhỏ | `fx-minimize` | `fx-minimize-effect` (lamp) | `fx-minimize-time` |
| Khôi phục | `fx-restore` | `fx-restore-effect` (lamp) | `fx-restore-time` |
| Phóng to / trả về | `fx-maximize` | `fx-maximize-effect` (smooth) | `fx-maximize-time` |
| Di chuyển (wobbly) | `fx-move` | `fx-move-strength` 1..10 (5) | — |

Thêm: `fx-dialogs` (áp cho cả hộp thoại, mặc định tắt), `fx-particle-size` (2..24 px), `fx-dust-direction` (left/right).

Thành phần nào tắt thì GNOME chạy hiệu ứng gốc của nó.

| Nhóm | Id |
|---|---|
| Transform | `fade` `zoom` `pop` `slide` `drop` `fold` |
| Phân rã / tích tụ (shader) | `dissolve` `burn` `dust` `smoke` `scatter` `vortex` `mosaic` `melt` |
| Lưới | `lamp` (chỉ thu nhỏ / khôi phục), wobbly |
| Đổi kích thước | `smooth` `spring` `crossfade` |

Mỗi hiệu ứng chạy hai chiều: đóng là phân rã, mở là tích tụ lại.

### 8.2 Cách chạy

```
wm signal (map / destroy / minimize / unminimize / size-changed)
  → Main.wm xử lý trước, đưa actor vào _mapping / _destroying / ...
  → WindowAnimations._takeOver(): dừng transition của GNOME, thay bằng của mình
  → hết hiệu ứng: Main.wm._xxxDone() → GNOME tự dọn như bình thường
```

- **Không patch prototype.** Nếu GNOME đổi tên các hàm trong `NEEDED` thì phần mở/đóng/thu nhỏ/phóng to tự tắt và ghi một dòng cảnh báo.
- Thêm hiệu ứng: một mục trong `catalog.js`; nếu là shader thì thêm GLSL trong `glsl.js`. Prefs và test tự nhận.
- Màu trong shader là **premultiplied** từ đầu tới cuối. Chia cho alpha sẽ ra viền sáng quanh cửa sổ.
- Shader và lamp dùng lại texture đã cache của cửa sổ, chỉ vẽ lại lớp hiệu ứng. Wobbly phải dựng lại texture mỗi khung vì cửa sổ đang di chuyển.

### 8.3 Chi phí đo được

Shell headless, 2560×1600@240, scale 1.33, cửa sổ 1750×1050 logic, GPU Intel, máy đang có tải khác. Ngân sách một khung là 4.17 ms. Cột CPU+GPU ép GPU chạy xong trong khung nên cao hơn thực tế.

| Hiệu ứng | CPU, median / p95 (ms) | CPU+GPU, median / p95 (ms) | Khung trễ |
|---|---|---|---|
| GNOME gốc | 0.43 / 0.69 | 0.79 / 1.95 | 0 / 194 |
| zoom | 0.42 / 0.67 | 2.13 / 4.00 | 0 / 169 |
| lamp | 0.91 / 1.23 | 2.34 / 4.26 | 0 / 170 |
| burn | 0.36 / 0.68 | 2.58 / 3.19 | 0 / 171 |
| dust | 0.42 / 0.71 | 2.51 / 3.66 | 4 / 162 |
| scatter | 0.41 / 0.64 | 2.97 / 4.06 | 0 / 169 |
| vortex | 0.36 / 0.52 | 2.53 / 3.71 | 0 / 170 |
| kéo cửa sổ, không hiệu ứng | 0.62 / 0.96 | 1.90 / 2.77 | 0 / 165 |
| wobbly | 1.12 / 1.61 | 4.46 / 7.41 | 1 / 164 |

### 8.4 Giới hạn đã biết

- Ảnh chụp **một vùng** màn hình đúng lúc lamp hoặc wobbly đang chạy sẽ thiếu cửa sổ đó. `Shell.Screenshot` bỏ qua mọi actor có `Clutter.DeformEffect`; màn hình thật vẫn vẽ đúng.
- Cửa sổ fullscreen giữ hiệu ứng của GNOME.
- Ở scale lẻ, cửa sổ hơi mềm nét trong lúc hiệu ứng shader/lưới chạy, vì Clutter dựng texture ở scale nguyên rồi thu lại.
