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

Trang **Windows FX** có một hàng cho mỗi hành động: ô chọn hiệu ứng, nút **Customize** và công tắc. Customize (hoặc bấm vào hàng) mở cửa sổ riêng của hành động đó: hiệu ứng chạy lặp ở trên, bên dưới là hiệu ứng, thời lượng và các tùy chọn riêng; chọn là lưu và phát lại ngay (mục 8.5). Moving không có thời lượng (người dùng kéo bao lâu tùy ý) mà có độ mạnh. Focused Window không có ô chọn hiệu ứng.

| Thành phần | Bật/tắt | Hiệu ứng (mặc định) | Thời lượng, ms (0 = tự động) |
|---|---|---|---|
| Mở | `fx-open` | `fx-open-effect` (zoom) | `fx-open-time` |
| Đóng | `fx-close` | `fx-close-effect` (zoom) | `fx-close-time` |
| Thu nhỏ | `fx-minimize` | `fx-minimize-effect` (lamp) | `fx-minimize-time` |
| Khôi phục | `fx-restore` | `fx-restore-effect` (lamp) | `fx-restore-time` |
| Phóng to / trả về | `fx-maximize` | `fx-maximize-effect` (smooth) | `fx-maximize-time` |
| Di chuyển | `fx-move` | `fx-move-effect` (wobbly) | — (`fx-move-strength` 1..10, mặc định 5) |
| Viền sáng cửa sổ đang focus | `fx-focus` | mục 8.6 | — |

Thêm: `fx-dialogs` (áp cho cả hộp thoại, mặc định tắt), và các tùy chọn dùng chung, chỉ hiện ở hiệu ứng nào đọc tới: `fx-particle-size` (2..64 px), `fx-particle-shape` (circle/square), `fx-dust-direction` (left/right), màu ánh sáng `fx-focus-color` (chung với viền sáng, mục 8.6).

Thành phần nào tắt thì GNOME chạy hiệu ứng gốc của nó.

| Nhóm | Id |
|---|---|
| Transform | `fade` `zoom` `pop` `slide` `drop` `fold` |
| Phân rã / tích tụ (shader) | `dissolve` `burn` `dust` `smoke` `scatter` `vortex` `shatter` `mosaic` `hexagons` `melt` |
| Ánh sáng (shader) | `portal` `scan` `matrix` `glitch` `tube` |
| Hình khối (shader) | `flip` `swing` `tip` `blinds` `roll` `ripple` |
| Lưới | `lamp` (chỉ thu nhỏ / khôi phục) |
| Phóng to / trả về | `smooth` `spring` `crossfade` `stretch` `jelly` `flip` `shock` `shine` `dissolve` `mosaic` `hexagons` `burn` `glitch` |
| Di chuyển | `wobbly` `pendulum` `tilt` `lift` `rubber` `trail` `sparks` |

Tròn/vuông có tác dụng ở `dissolve` `dust` `smoke` `scatter` `vortex` và `sparks`.

Mỗi hiệu ứng chạy hai chiều: đóng là phân rã, mở là tích tụ lại.

### 8.2 Cách chạy

```
wm signal (map / destroy / minimize / unminimize / size-changed)
  → Main.wm xử lý trước, đưa actor vào _mapping / _destroying / ...
  → WindowAnimations._takeOver(): dừng transition của GNOME, thay bằng của mình
  → hết hiệu ứng: Main.wm._xxxDone() → GNOME tự dọn như bình thường
```

- **Không patch prototype.** Nếu GNOME đổi tên các hàm trong `NEEDED` thì phần mở/đóng/thu nhỏ/phóng to tự tắt và ghi một dòng cảnh báo.
- `windowAnimations.js` chỉ lo phần cửa sổ và `Main.wm`. Phần chạy hiệu ứng nằm ở `player.js`, dùng chung cho cửa sổ thật và preview.
- Thêm hiệu ứng: một mục trong `catalog.js`; nếu là shader thì thêm GLSL trong `glsl.js` (thân của nhóm ánh sáng ở `glslLight.js`, nhóm hình khối ở `glslShape.js`). Prefs, preview và test tự nhận. `uses` cho biết hiệu ứng đọc tùy chọn dùng chung nào, để cửa sổ cấu hình hiện đúng hàng.
- Mọi uniform truyền vào `setup()` / `show()` là một **danh sách** số. Số trần bị GJS đổi thành kiểu khác, uniform đó giữ giá trị cũ và hiệu ứng vẽ sai mà không báo lỗi.
- Phóng to / trả về: hình cũ (clone của GNOME) nằm trên và rời đi bằng `shader` hoặc mờ dần, hình mới có thể chạy `newShader`. Hiệu ứng khác bắt đầu giữa chừng thì `_takeOver()` kết thúc hiệu ứng cũ trước.
- Kéo cửa sổ: `windowMoves.js` theo dõi `grab-op-begin` / `grab-op-end` và vị trí cửa sổ, `moveEffects.js` chạy hiệu ứng, `moveModels.js` là phần toán (lò xo, tốc độ, tia lửa; có unit test). Timeline tự dừng khi không còn gì chuyển động, kể cả lúc còn giữ chuột. Cửa sổ bị maximize, tile, đóng, hoặc mở overview giữa chừng thì hiệu ứng bị gỡ ngay.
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

Đo lại cùng điều kiện khi thêm hiệu ứng, lúc máy rất bận (load average khoảng 60), nên p95 và số khung trễ dao động mạnh giữa các lần; chỉ ghi median CPU+GPU:

| Nhóm | Median CPU+GPU (ms) |
|---|---|
| Mở / đóng, làm mốc | zoom 1.49, burn 2.55, scatter 3.00 |
| Mở / đóng, mới | portal 2.09, dissolve 2.12, tube 2.23, hexagons 2.25, blinds 2.28, flip 2.38, swing 2.58, matrix 2.25–3.19, scan 2.64, roll 2.64, tip 2.64, ripple 2.67, glitch 2.71, shatter 3.12 |
| Hạt 64 px | melt 1.99, dissolve 2.36, burn 2.50, smoke 2.53, dust 2.68, vortex 2.78, scatter 3.01 (như hạt nhỏ) |
| Phóng to (cửa sổ phủ cả màn hình) | smooth 4.38 làm mốc; shock 3.32, jelly 3.56, shine 3.68, dissolve 4.37, glitch 4.43, flip 4.56 |
| Kéo cửa sổ | không hiệu ứng 2.13–2.38 làm mốc; pendulum 2.15–2.42, lift 2.35, rubber 2.42, sparks 2.63, tilt 2.98–3.16, trail 3.51, wobbly 3.34–3.96 |

Phóng to là lúc nặng nhất: Clutter vẽ lại cửa sổ vào texture của shader ở mỗi khung khi kích thước còn đổi. Vì vậy phần đổi kích thước chỉ chiếm nửa đầu thời lượng, nửa sau shader dùng lại texture đó.

### 8.4 Giới hạn đã biết

- Ảnh chụp **một vùng** màn hình đúng lúc lamp hoặc wobbly đang chạy sẽ thiếu cửa sổ đó. `Shell.Screenshot` bỏ qua mọi actor có `Clutter.DeformEffect`; màn hình thật vẫn vẽ đúng.
- Cửa sổ fullscreen giữ hiệu ứng của GNOME.
- Ở scale lẻ, cửa sổ hơi mềm nét trong lúc hiệu ứng shader/lưới chạy, vì Clutter dựng texture ở scale nguyên rồi thu lại.

### 8.5 Xem trước

```
effectDialog.js (tiến trình prefs)                 preview.js (shell)
  chừa một ô trống 592×333
  Preview(title, area, component)  ── D-Bus ──▶  tìm cửa sổ theo pid của bên gọi + title
                                                  vẽ desktop thu nhỏ, là con của window actor đó
  ghi GSettings  ── dconf ──▶  "changed"      ──▶  phát lại từ đầu
```

GTK không chạy được các hiệu ứng này (lưới và shader của Clutter), nên shell vẽ, bằng chính `player.js`. Preview vì vậy không thể khác hiệu ứng thật.

- D-Bus: `org.gnome.Shell`, path `/io/github/hsx2coder/WindowsFx`, interface `io.github.hsx2coder.WindowsFx` (`previewApi.js`). Pid lấy từ bus, không nhận từ tham số: một tiến trình chỉ vẽ được lên cửa sổ của chính nó.
- Xem được cả khi `fx-enabled` hoặc hành động đang tắt.
- Chỉ chạy khi cửa sổ đang hiện: thu nhỏ hoặc sang workspace khác thì dừng hẳn. Đóng cửa sổ, hoặc bên gọi chết, thì actor bị hủy theo.
- Khóa màn hình gỡ preview; cửa sổ hỏi lại khi được focus.
- Ô trống tự ghi lý do khi không có preview: shell đang chạy bản cũ (cần đăng xuất), hoặc animation của hệ thống đang tắt. Shell cũ nhưng đã có preview cho hành động khác thì trả về `false`, giống như khi không tìm thấy cửa sổ, nên câu báo nêu cả hai khả năng.
- Desktop thu nhỏ vẽ ở tỉ lệ 0.5, nên cỡ hạt so với cửa sổ gần như thật. Tính theo px logic của Wayland; chế độ layout vật lý (scale nguyên, tắt `scale-monitor-framebuffer`) chưa thử.
- Chi phí khi mở (cùng điều kiện mục 8.3): CPU median 0.34–0.92 ms mỗi khung; khoảng cách khung quá 1.5 lần ngân sách: zoom 1/185, dust 12/392, vortex 2/338, burn 1/338, lamp 1/216, wobbly 0/803.

### 8.6 Viền sáng cửa sổ đang focus

Một đường viền và một quầng sáng tỏa ra ngoài cửa sổ đang focus. Cửa sổ maximize, fullscreen hoặc phủ kín màn hình không có viền.

| Key | Giá trị (mặc định) | Ý nghĩa |
|---|---|---|
| `fx-focus` | bool (true) | bật/tắt; chỉ có tác dụng khi `fx-enabled` bật |
| `fx-focus-color` | `accent` hoặc `#rrggbb` (`accent`) | giá trị không hợp lệ được coi là `accent`; cũng là màu của các hiệu ứng ánh sáng |
| `fx-focus-size` | 0..60 px (28) | quầng sáng tỏa xa bao nhiêu |
| `fx-focus-strength` | 10..100 % (65) | độ sáng của quầng |
| `fx-focus-line` | 0..6 px (2) | bề dày đường viền, 0 là không có |

| File | Việc |
|---|---|
| `glow.js` | tính ảnh góc và ảnh cạnh, suy ra bán kính góc từ ảnh; toán thuần, có unit test |
| `glowFrame.js` | actor viền: 4 góc + 4 cạnh dùng chung vài texture nhỏ; cửa sổ thật và preview dùng chung |
| `windowCorners.js` | đọc hai góc trái (trên, dưới) của cửa sổ thật |
| `focusGlow.js` | theo dõi focus, đặt viền ngay trên cửa sổ đó |

- **Viền là anh em của window actor trong `global.window_group`, không phải con.** Nếu là con: Mutter không tính nó vào vùng vẽ lại của cửa sổ X11 (để lại vệt), và nó lọt vào hình khi chia sẻ cửa sổ, vào clone của Alt+Tab và overview.
- Vị trí, kích thước, scale, opacity đi theo cửa sổ bằng `BindConstraint` và `bind_property`, trong cùng khung hình; JS chỉ chạy một lần `allocate` khi cửa sổ di chuyển hoặc đổi kích thước. Hiệu ứng shader, lamp, wobbly và nghiêng 3D làm biến dạng cửa sổ nên viền tắt trước (`hold`) và sáng lại khi xong (`release`); các hiệu ứng di chuyển còn lại thì viền đi theo.
- Mutter xếp lại thứ tự cửa sổ thì viền có thể lệch chỗ, nên mỗi lần `restacked` nó tự về ngay trên cửa sổ của mình.
- Mỗi app bo góc một kiểu, nên bán kính được đo từ alpha của ảnh góc 32×32 px, 300 ms sau khi cửa sổ sáng lên hoặc đổi kích thước (đang có animation thì chờ tiếp), mỗi kích thước một lần. Chưa đo được thì dùng 12 px.
- Cửa sổ nằm trọn trong một màn hình thì quầng sáng bị cắt ở mép màn hình đó, không hắt sang màn hình bên cạnh.

Chi phí đo được (shell headless, 2560×1600@240, scale 1.33, cửa sổ 900×620 logic, CPU của luồng chính, median mỗi khung):

| Tình huống | Không viền (ms) | Có viền (ms) |
|---|---|---|
| đứng yên | — | 0 khung trong 2 giây |
| vẽ lại toàn màn hình liên tục | 0.64–0.67 | 0.70–0.71 |
| di chuyển cửa sổ | 0.60–0.61 | 0.67–0.69 |

Đo góc tốn 2–4 ms trên luồng chính. Mỗi lần đổi focus có thêm khoảng 0.2 giây vẽ lại cho phần sáng dần.

Giới hạn: cửa sổ bo góc quá khoảng 30 px, hoặc nhỏ hơn 64 px, dùng bán kính đã biết hoặc 12 px. Góc phải được coi là giống góc trái.
