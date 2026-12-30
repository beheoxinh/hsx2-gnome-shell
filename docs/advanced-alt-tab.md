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
- Windows FX: hiệu ứng cửa sổ và màn hình Show Apps, bật/tắt và chọn kiểu riêng cho từng thao tác (mục 8)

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
- Window Sizing: `org.gnome.shell.extensions.window-sizing`, path `/org/gnome/shell/extensions/window-sizing/`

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
| Show Apps: cả màn hình | `fx-apps-screen` | `fx-apps-screen-effect` (grow) | `fx-apps-screen-time` (đóng: mục 8.8) |
| Show Apps: biểu tượng | `fx-apps` | `fx-apps-effect` (cascade) | `fx-apps-time` (đóng: mục 8.8) |
| Viền sáng cửa sổ đang focus | `fx-focus` | mục 8.6 | — |

Thêm: `fx-dialogs` (áp cho cả hộp thoại, mặc định tắt), và các tùy chọn dùng chung, chỉ hiện ở hiệu ứng nào đọc tới: `fx-particle-size` (2..64 px), `fx-particle-shape` (circle/square), `fx-dust-direction` (left/right), màu ánh sáng `fx-focus-color` (chung với viền sáng, mục 8.6).

Thành phần nào tắt thì GNOME chạy hiệu ứng gốc của nó.

| Nhóm | Id |
|---|---|
| Transform | `fade` `zoom` `pop` `slide` `drop` `fold` |
| Phân rã / tích tụ (shader) | `dissolve` `burn` `dust` `smoke` `scatter` `vortex` `shatter` `mosaic` `hexagons` `melt` |
| Ánh sáng (shader) | `portal` `scan` `matrix` `glitch` `tube` |
| Hình khối (shader) | `flip` `swing` `tip` `blinds` `roll` `ripple` |
| Lưới | `lamp` (chỉ thu nhỏ / khôi phục; ở Show Apps bay về nút Show Apps) |
| Biểu tượng (chỉ Show Apps, mục 8.7) | `cascade` `rain` `fountain` `cards` `wave` `twirl` |
| Phóng to / trả về | `smooth` `spring` `crossfade` `stretch` `jelly` `flip` `shock` `shine` `dissolve` `mosaic` `hexagons` `burn` `glitch` |
| Di chuyển | `wobbly` `pendulum` `tilt` `lift` `rubber` `trail` `sparks` |

Tròn/vuông có tác dụng ở `dissolve` `dust` `smoke` `scatter` `vortex` và `sparks`.

Mỗi hiệu ứng chạy hai chiều: đóng là phân rã, mở là tích tụ lại.

**Tùy chọn riêng của từng hiệu ứng.** Nằm dưới phần chung trong cửa sổ Customize, đổi theo hiệu ứng đang chọn. Chưa chỉnh thì giá trị là *tự động*; nút hoàn tác cạnh ô số đưa về tự động. Mỗi hành động có bản riêng: đóng và mở cùng dùng `zoom` vẫn chỉnh khác nhau được.

| Hiệu ứng | Tùy chọn (tự động) |
|---|---|
| `zoom` `pop` | cỡ lúc đầu (70 / 60 %); `pop` thêm độ nảy (50 %) |
| `slide` `drop` | hướng (dưới), quãng đường (20 %); `drop` thêm độ nghiêng khi đóng (5°) |
| `fold` `flip` `tip` | trục hoặc cạnh |
| `swing` | góc (88°), số lần đung đưa (3) |
| `blinds` `roll` | số nan (0 = theo bề rộng), cỡ cuộn (26 px) |
| `dissolve` `burn` | cỡ mảng (70 / 110 px); `burn` thêm độ sáng tàn lửa (100 %) |
| `dust` `smoke` | quãng bay (150 px), độ tản (70 %) |
| `scatter` `vortex` `shatter` | quãng bay (70 % / — / 35 %), độ xoay (14° / 170° / —), độ rơi (`shatter`, 260 px) |
| `mosaic` `hexagons` `melt` | cỡ ô (56 px), lan từ giữa (60 %), độ lệch (55 %) |
| `ripple` `shock` `jelly` | cao, dài hoặc rộng của sóng; `jelly` thêm số lần rung (5) |
| `portal` `scan` `matrix` `glitch` `tube` `shine` | cỡ và độ sáng của phần ánh sáng |
| `lamp` | độ uốn (45 %) |
| `cascade` | thứ tự (Diagonal), độ so le (55 %), cỡ lúc đầu (55 %), quãng nhô lên (28 px) |
| `rain` | thứ tự (Random), độ so le (60 %), độ cao rơi (260 px), độ xoay (12°) |
| `fountain` | thứ tự (From the Show Apps Button), độ so le (50 %), cỡ lúc đầu (15 %) |
| `cards` | thứ tự (Diagonal), độ so le (50 %), trục lật (dọc) |
| `wave` | độ so le (50 %), quãng trượt (140 px) |
| `twirl` | thứ tự (From the Middle), độ so le (55 %), góc xoay (140°), cỡ lúc đầu (10 %) |
| `smooth` `spring` `stretch` | kiểu tốc độ; độ nảy (50 %); chiều chạy trước (ngang), phần chồng nhau (35 %) |
| `wobbly` | độ cứng, độ hãm (theo strength), uốn tối đa (35 %) |
| `pendulum` `tilt` | góc tối đa (theo strength), độ nảy (76 / 55 %) |
| `lift` `rubber` | độ nhấc, độ giãn tối đa (theo strength), độ nảy (45 / 68 %) |
| `trail` | **độ trễ** giữa hai ảnh (14 + 7 × strength ms), số ảnh (4), độ đậm (42 %) |
| `sparks` | số tia mỗi 100 px (theo strength), thời gian sống (750 ms), tốc độ, trọng lực |

Tất cả nằm trong **một** key `fx-options` kiểu `a{si}`: `'<thành phần>/<hiệu ứng>/<tùy chọn>' → số`, ví dụ `'move/trail/delay': 200`. Chỉ lưu những gì người dùng đã chỉnh. Giá trị ngoài khoảng bị kéo về biên khi đọc.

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
- Thêm tùy chọn: một dòng trong `options.js`. Shader đọc nó bằng `fx_opt_<tên>` (uniform tự khai báo), phần JS nhận qua `options.<tên>`. Hàng trong cửa sổ cấu hình và phần lớn test tự có.
- **Không dùng `delay` cho transition có `onStopped`.** Clutter không báo gì khi transition bị dừng lúc còn chờ, nên phần dọn dẹp không chạy. Nửa sau của `flip` từng để lại shader trên cửa sổ vì vậy; giờ nó chờ bằng `progress` chạy từ 2 về 0.
- Mọi uniform truyền vào `setup()` / `show()` là một **danh sách** số. Số trần bị GJS đổi thành kiểu khác, uniform đó giữ giá trị cũ và hiệu ứng vẽ sai mà không báo lỗi.
- Phóng to / trả về: hình cũ (clone của GNOME) nằm trên và rời đi bằng `shader` hoặc mờ dần, hình mới có thể chạy `newShader`. Hiệu ứng khác bắt đầu giữa chừng thì `_takeOver()` kết thúc hiệu ứng cũ trước.
- Kéo cửa sổ: `windowMoves.js` theo dõi `grab-op-begin` / `grab-op-end` và vị trí cửa sổ, `moveEffects.js` chạy hiệu ứng, `moveModels.js` là phần toán (lò xo, tốc độ, tia lửa; có unit test). Timeline tự dừng khi không còn gì chuyển động, kể cả lúc còn giữ chuột. Cửa sổ bị maximize, tile, đóng, hoặc mở overview giữa chừng thì hiệu ứng bị gỡ ngay.
- **Điểm đang nắm phải ở dưới con trỏ.** Wobbly ghim đúng điểm trên lưới (trọng số Bernstein) chứ không ghim nút lưới gần nhất. Nắm lại khi cửa sổ còn đang chuyển động thì điểm tựa trượt sang chỗ mới trong khoảng 60 ms, vì đổi `pivot_point` ngay sẽ làm hình nhảy. Rubber cho mép sau đi trễ, không bao giờ kéo cửa sổ ngược hướng tay.
- Mô phỏng chia thời gian của khung thành các bước đều nhau (`inSteps()`). Bước cố định 4 ms không khớp khung 240 Hz (4.17 ms): thỉnh thoảng một khung chạy hai bước, nhìn thấy giật.
- Thả chuột ra thì lò xo mỏi dần (`TIRING`): độ nảy cao nhất vẫn nằm yên sau khoảng 3.3 s.
- Kéo ra khỏi trạng thái maximize: phần đổi kích thước chạy tối đa 250 ms (bằng GNOME), không chia hai bước, và hình cũ đi theo con trỏ (`keepWith()`). Hiệu ứng kéo chỉ bắt đầu khi phần đó xong.
- Màu trong shader là **premultiplied** từ đầu tới cuối. Chia cho alpha sẽ ra viền sáng quanh cửa sổ.
- Shader và lamp dùng lại texture đã cache của cửa sổ, chỉ vẽ lại lớp hiệu ứng. Wobbly phải dựng lại texture mỗi khung vì cửa sổ đang di chuyển.
- Hiệu ứng offscreen mới phải có `vfunc_create_texture()` gọi `borrowTexture()` và `vfunc_set_actor(null)` gọi `returnTexture()` (sau `super`), như các lớp trong `shaders.js` và `meshes.js`.
- Một lần kéo bắt đầu giữa lúc stage đang layout. Actor tạo ở đó phải được `allocate` ngay (`Motion.restack()`), nếu không Clutter ghi cảnh báo "needs an allocation" cho từng actor.

### 8.3 Chi phí đo được

Shell headless, 2560×1600@240, scale 1.33, cửa sổ 1500×900 logic, GPU Intel. CPU là thời gian luồng chính thật sự chạy (`schedstat`), GPU là thời gian engine render bận (`drm-engine-render`), nên chương trình khác đang chạy không làm sai số. Ngân sách một khung ở 240 Hz là 4.17 ms cho mỗi bên.

| Nhóm | CPU mỗi khung (ms) | GPU mỗi khung (ms) | GNOME gốc, CPU / GPU |
|---|---|---|---|
| Mở / đóng / thu nhỏ | 0.53–0.97 | 0.71–2.09 | 0.83 / 0.33 (thu nhỏ) |
| Phóng to / trả về | 0.87–1.64 | 1.14–2.71 | 1.41 / 1.81 |
| Kéo cửa sổ | 1.21–1.86 | 0.29–0.95 | 1.11 / 0.57 (không hiệu ứng) |
| App vẽ lại cả cửa sổ liên tục, có viền sáng | 1.67 | 0.63 | 1.55 / 0.61 |
| Máy đứng yên, có hoặc không có viền sáng | 0 khung | 0 khung | 0 khung |

Nặng nhất: burn (1.63 / 2.71) và glitch (1.64 / 2.56) khi phóng to; tilt (1.86 CPU) khi kéo. Hiệu ứng 350 ms vẽ được 77–86 khung, tức gần đủ 84 khung của 240 Hz.

Phóng to là lúc nặng nhất: Clutter vẽ lại cửa sổ vào texture của shader ở mỗi khung khi kích thước còn đổi. Vì vậy phần đổi kích thước chỉ chiếm nửa đầu thời lượng, nửa sau shader dùng lại texture đó.

**Khung đầu tiên.** Hiệu ứng shader và lưới vẽ cửa sổ vào một texture lớn bằng cửa sổ (khoảng 40 MB với cửa sổ trên). Xin texture đó thường tốn 4–14 ms ở khung đầu, và Clutter giữ nó tới lần dọn rác của GJS. `textures.js` vì vậy chuyển texture cho hiệu ứng kế tiếp có cùng kích thước:

| | Trước | Sau |
|---|---|---|
| Khung đầu, cửa sổ lớn, hiệu ứng lặp lại trong 10 giây | thường 4–14 ms | 0.1–1.5 ms |
| Bộ nhớ GPU thêm sau 8 hiệu ứng liên tiếp | 373 MB | 91 MB |

Tối đa 3 texture chờ, trong 10 giây; tắt tính năng thì bỏ ngay. Lần chạy đầu của mỗi shader trong một phiên, và hiệu ứng đầu sau hơn 10 giây nghỉ, vẫn có một khung đầu dài, tới khoảng 30 ms với cửa sổ lớn.

**Chạy lâu.** Mở và đóng 619 cửa sổ, cộng 54 lần thu nhỏ, phóng to và kéo trong khoảng một phút, lần lượt mọi hiệu ứng: RSS 311.9 → 312.3 MB (dao động 312–321), GNOME gốc với 667 cửa sổ 307.6 → 309.5 MB. Số đối tượng JS không tăng, không còn actor hay handler nào sót lại. Bộ nhớ GPU về mức cũ trong khoảng 20 giây sau hiệu ứng cuối. Màn hình đứng yên thì driver giữ bộ đệm của nó lâu hơn (đo được 400–1000 MB), và trả lại khi có thứ gì đó được vẽ: sau 3 giây kéo cửa sổ còn 202 MB, lúc đầu 262 MB.

**Độ lệch khi kéo.** Khoảng cách từ điểm đang nắm tới con trỏ, strength 10, cùng shell headless như trên:

| Tình huống | Trước | Sau |
|---|---|---|
| Kéo thường, wobbly | tới 51 px | 0.1 px |
| Move từ menu cửa sổ, wobbly | 74 px | 0.7–2.9 px |
| Nắm lại lúc còn chuyển động, bước nhảy lớn nhất trong một khung | rubber 151, lift 31, wobbly 16 px | 7, 2, 5 px |
| Kéo ra khỏi maximize, thời gian sai cỡ | 547–618 ms | 308–360 ms (GNOME gốc 328) |
| Kéo ra khỏi maximize, hình cũ lệch | 164–168 px | 58–72 px (GNOME gốc 56) |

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
- Chỉ chạy khi cửa sổ đang hiện: thu nhỏ hoặc sang workspace khác thì dừng hẳn. Cửa sổ mất focus thì chạy nốt vòng đang dở rồi nghỉ, có focus lại thì chạy tiếp. Đóng cửa sổ, hoặc bên gọi chết, thì actor bị hủy theo.
- Khóa màn hình gỡ preview; cửa sổ hỏi lại khi được focus.
- Ô trống tự ghi lý do khi không có preview: shell đang chạy bản cũ (cần đăng xuất), hoặc animation của hệ thống đang tắt. Shell cũ nhưng đã có preview cho hành động khác thì trả về `false`, giống như khi không tìm thấy cửa sổ, nên câu báo nêu cả hai khả năng.
- Desktop thu nhỏ vẽ ở tỉ lệ 0.5, nên cỡ hạt so với cửa sổ gần như thật. Tính theo px logic của Wayland; chế độ layout vật lý (scale nguyên, tắt `scale-monitor-framebuffer`) chưa thử.
- Chi phí khi đang chạy, mỗi giây: luồng chính 54 ms (mở), 78 ms (phóng to), 243 ms (kéo), 68 ms (viền sáng); GPU 12–120 ms. Khi nghỉ: 0 khung.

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

### 8.7 Show Apps

Màn hình danh sách app của GNOME (Show Apps). `src/windowFx/appGrid.js` điều khiển, `gridFx.js` chạy hiệu ứng lên các actor, `iconMotion.js` là phần toán (thứ tự, độ trễ, dáng lúc đầu của từng biểu tượng; có unit test). Cấu hình ở trang Windows FX, nhóm **Show Apps**: `fx-apps` (bật/tắt), `fx-apps-effect`, `fx-apps-time` (0 = thời lượng của hiệu ứng), `fx-apps-close` (hiệu ứng cả lúc đóng), `fx-apps-close-effect`, `fx-apps-close-time` (mục 8.8).

**GNOME làm gì.** `ControlsManagerLayout` tính chỗ của lưới app từ `_stateAdjustment`, nên lưới trượt từ dưới lên cùng lúc với cửa sổ và dash. Không có actor nào của lưới bị GNOME động tới, trừ vị trí do layout đặt.

**Cách gắn vào.**

- Không patch prototype. Chỉ một hàm trên **một object**, `layout_manager._getAppDisplayBoxForState`, được bọc: trong lúc hiệu ứng chạy nó trả vị trí của trạng thái APP_GRID, nên lưới đứng yên đúng chỗ rồi hiệu ứng chạy trên đó. Tắt thì trả lại đúng hàm cũ (nếu ai đó bọc tiếp thì để nguyên cái của họ, bản của mình chỉ cho qua).
- Hiệu ứng nằm trên `appDisplay._box` (hộp lưới, GNOME không đụng tới) hoặc trên từng biểu tượng. Hiệu ứng của cả lưới dùng nguyên `player.js` (mọi hiệu ứng của mục 8.1 chạy được: transform, shader, lamp). Sáu hiệu ứng **biểu tượng** chỉ có ở đây: biểu tượng vào lần lượt, mỗi cái một dáng riêng.
- Biểu tượng chuyển động bằng transition ngầm của Clutter (`save_easing_state()` rồi gán thuộc tính), không qua `ease()` của Shell: với 24 biểu tượng, phần khởi động là 1,3 ms so với 4,5 ms; đo cả lượt `start()` giảm từ 4,5–8,1 ms xuống 2,5–3,9 ms (trung vị). Các setter `set_easing_duration`/`set_easing_delay` của Shell đã nhân `slow_down_factor` sẵn nên code không nhân lại; một `Clutter.Timeline` chung báo lúc biểu tượng cuối tới nơi (timeline thì phải tự nhân).
- Thời gian do hiệu ứng tự chạy, không đi theo `_stateAdjustment`, nên thời lượng là của người dùng. Lúc đóng bị cắt còn bằng phần transition của GNOME chưa chạy hết (tối thiểu 120 ms), vì overview biến mất khi nó xong.
- Vuốt trên touchpad (`gestureInProgress`) thì để GNOME làm: lưới đi theo ngón tay.
- Đóng giữa lúc đang mở, hoặc ngược lại: hiệu ứng **đi ngược lại từ chỗ đang đứng** (`halt()` rồi `resume`), cùng một hiệu ứng, không nhảy về đầu. Với biểu tượng: mỗi cái quay lại từ dáng hiện tại, thời gian bằng 0.45 thời lượng (tối thiểu 90 ms), mọi biểu tượng cùng lúc.
- Tìm kiếm, đổi trang, chuyển giữa cửa sổ và lưới: lưới ẩn (`appDisplay.visible = false`) hoặc đổi trạng thái thì mọi thứ của hiệu ứng được dọn (`_abandon()`); khi GNOME chạy xong transition thì lưới về đúng chỗ GNOME đặt và layout được báo lại (`queue_relayout()`) trước khung kế. `adjustment` không có signal cho điểm kết thúc nên nghe `stopped` của transition `value`.
- Tắt animation hệ thống (`enable-animations`) hoặc `fx-apps-close` thì phần đó để GNOME. Tắt `fx-apps` giữa chừng thì dọn ngay.

**Thứ tự và độ so le.** Mỗi biểu tượng có hạng 0..1 theo `Order`: Reading Order, From the Middle, Towards the Middle, Columns, Diagonal, Random, From the Show Apps Button. `Stagger` là phần thời gian dùng để xuất phát lần lượt:

```
delay    = hạng * stagger * thời lượng       (đóng thì ngược lại, cái cuối đi trước)
duration = (1 - stagger) * thời lượng
```

nên biểu tượng cuối luôn xong đúng lúc hết thời lượng, bất kể tùy chọn.

**Trang cài đặt.** Hộp thoại chọn hiệu ứng chia hai nhóm: *One Icon After Another* (6 hiệu ứng biểu tượng) và *The Whole List at Once* (28 hiệu ứng cả lưới). Tùy chọn có hơn 4 giá trị (`Order`, 7 giá trị) là danh sách thả xuống; tối đa 4 giá trị là dãy nút cạnh nhau (7 nút cạnh nhau bị cắt chữ, thấy được khi chụp hộp thoại).

**Nút Show Apps.** `fountain`, thứ tự *From the Show Apps Button* và `lamp` cần biết nút nằm đâu. Nút được tìm theo style class `show-apps` trong các actor đang hiện của giao diện (tối đa 600 actor, sâu 9 tầng, bỏ `overviewGroup` và `window_group`), vì Dash to Panel có nút riêng trên taskbar; không thấy thì dùng nút của dash GNOME, rồi giữa đáy màn hình chính.

**Chỗ của biểu tượng.** Hiệu ứng cần vị trí biểu tượng thì ẩn lưới tới khi layout xong (`ensureAllocation()`), đo vị trí rồi mới chạy. Một lần chạy dở thì lấy lại vị trí đã đo lúc đầu, vì biểu tượng đang bay không còn ở chỗ của nó.

**Đo được** (gnome-shell headless trên GPU Intel của máy, màn hình ảo 2560×1600 @240 Hz, scale 1 (máy thật là 1,3333), hiệu ứng đặt thời lượng 600 ms, GNOME gốc giữ 250 ms của nó, trung bình 4 lượt, cửa sổ đo lúc mở 900 ms). GPU là `drm-engine-render` của tiến trình shell, CPU là của luồng chính. "Khung trễ" là khoảng cách giữa hai khung > 6,25 ms (một khung rưỡi ở 240 Hz).

| Hiệu ứng | Mở: frame / khung trễ | Mở: GPU, CPU (ms) | Đóng: GPU, CPU (ms) |
|---|---|---|---|
| GNOME gốc (đầu lượt, 250 ms) | 50 / 0,5 | 94, 288 | 107, 204 |
| GNOME gốc (cuối lượt) | 43 / 1,8 | 84, 282 | 114, 254 |
| cascade | 137 / 1 | 120, 284 | 128, 201 |
| rain | 131 / 1,3 | 107, 255 | 126, 134 |
| fountain | 134 / 1 | 216, 331 | 158, 202 |
| cards | 134 / 1 | 110, 323 | 126, 206 |
| wave | 133 / 1,8 | 113, 334 | 132, 205 |
| twirl | 134 / 1,3 | 118, 348 | 123, 183 |
| fade | 137 / 0,5 | 156, 336 | 119, 206 |
| zoom | 136 / 0,8 | 158, 398 | 123, 224 |
| dissolve | 135 / 1,8 | 229, 212 | 146, 171 |
| burn | 134 / 1,8 | 247, 207 | 165, 162 |
| lamp | 130 / 3,8 | 208, 368 | 120, 256 |

- Lúc mở 600 ms có tối đa 144 khung ở 240 Hz; hiệu ứng vẽ 130–137 khung. Trong lượt mở, dissolve, burn, lamp và fountain dùng GPU gấp khoảng 2,2–2,9 lần GNOME gốc; fade, zoom 1,7–1,9 lần; năm hiệu ứng biểu tượng còn lại 1,1–1,4 lần.
- Khựng luồng chính (rain, fountain, wave, twirl, burn, lamp; 10 lượt mỗi hiệu ứng, timer 2 ms): lần chờ dài nhất 35–42 ms với hiệu ứng, 41–102 ms với GNOME gốc trong cùng lượt chạy. Khoảng cách khung lớn (tới 110 ms) thỉnh thoảng xuất hiện ở cả hai; chưa xác định nguyên nhân.
- Đứng yên ở lưới app (đo 3 s): GPU 0,4–0,6 ms, 2–3 khung, cả khi `fx-apps` bật lẫn tắt.
- Kịch bản chức năng: 34 hiệu ứng, 646 kiểm tra đạt, 0 lỗi JS.
- Bộ nhớ (17 hiệu ứng cả lưới × 8 vòng, 1158 `Play` tạo ra và 1158 được thu hồi, số actor giữ 2600): RSS 389,7 → 395,2 MB, đứng yên từ vòng 3. Đối chứng GNOME gốc cùng thao tác: 384,4 → 395,0 MB.
- Lượt đo đầu có rò rỉ thật: `Play` bị dừng giữa chừng (đảo chiều) không bao giờ được `reset()`, handler `destroy` của nó ở lại trên từng biểu tượng. Vì vậy `halt()` bàn giao pivot cho lượt sau và tự gỡ handler.

**Giới hạn.**

- Chỉ biểu tượng của **trang đang xem** chạy hiệu ứng; trang khác đứng nguyên và đã ở trạng thái bình thường khi bạn lật tới.
- `fx-apps-close` tắt thì lưới trượt xuống như GNOME gốc.
- Overview bị hủy lúc tắt shell: mọi tham chiếu bị bỏ mà không chạm vào actor (`_onDestroyed()`), nếu không GJS ghi cảnh báo `has been already disposed` lúc đóng.

---

### 8.8 Chuyển cảnh cả màn hình Show Apps, và lúc đóng

`src/windowFx/screenFx.js`: hiệu ứng trên cả `overviewGroup` khi đi **từ desktop thẳng vào lưới app** và khi rời lưới. Phía dưới là một `Clutter.Clone` của `window_group`. Màn overview cửa sổ, vuốt touchpad và ô tìm kiếm vẫn là của GNOME.

**Cách gắn vào.** Bọc ba hàm trên đúng một object `ControlsManager`: `animateToOverview`, `animateFromOverview`, `gestureBegin`. Hàm gốc vẫn là thứ đặt trạng thái.

**Mở và đóng không đối xứng.**

- Mở: hiệu ứng chạy trên `overviewGroup` thật; GNOME được báo "xong" khi hiệu ứng kết thúc.
- Đóng: chụp stage thành một ảnh (`stage.paint_to_content`, đã ẩn mọi thứ nằm trên `overviewGroup` như panel, menu), báo GNOME "đã ẩn" **ngay**, rồi chạy hiệu ứng trên ảnh đó phía trên desktop thật. Ảnh không reactive: chuột và phím thuộc về desktop, bấm Show Apps lại thì mở được ngay. Bản đầu giữ overview (và modal grab) suốt hiệu ứng nên click bị nuốt hoặc xếp hàng rồi tự mở lại.
- Chỉ hiệu ứng có `behind` (`push`, `depth`) cần thêm clone desktop và nền đen lúc đóng.

**Thứ tự.** Hai hiệu ứng không chạy cùng lúc:

- Mở: màn hình vào xong rồi biểu tượng mới hiện.
- Đóng: biểu tượng đi trước (tối đa 300 ms) rồi màn hình mới đi (tối đa 600 ms). Người dùng tự đặt thời lượng đóng thì theo số đó (tối đa 1500 ms mỗi phần).

**Hiệu ứng đóng riêng.** `*-close-effect` là `same` (mặc định: hiệu ứng mở chạy ngược) hoặc id một hiệu ứng khác; `*-close-time` 0 = tự động. `*-close` tắt thì lúc đóng là của GNOME.

**Vuốt giữa lúc hiệu ứng đang chạy.** Bản đầu làm hỏng overview: hiệu ứng đóng không để lại transition nào cho `gestureBegin` cắt, nên vuốt lên lúc đang đóng cho ra `visible=false`, `shown=true`, modal vẫn giữ, log `Invalid overview shown transition from HIDING to SHOWN`, không mở lại được. GNOME gốc cùng thao tác: 12/12 đúng. Giờ `gestureBegin` kết thúc hiệu ứng trước rồi mới tới hàm gốc.

**Watchdog.** Mỗi lượt có một timer (thời lượng + 1 s): không thấy hiệu ứng kết thúc thì kết thúc hộ và báo GNOME, ghi một dòng cảnh báo `[windows-fx]`.

**Đo được lúc đóng** (headless, GPU Intel của máy, 1920×1200 logical scale 1,333; cũ là `8c6a775`):

| | GNOME về desktop sau | GPU cả lượt đóng |
|---|---|---|
| GNOME gốc | 267–292 ms | 83–104 ms |
| `shatter`, cũ | 627–639 ms | 412–425 ms |
| `shatter`, mới | 35–66 ms | 345–346 ms |
| `grow` + icon, cũ → mới | ~705 → ~337 ms (300 ms là phần icon) | 199–267 → 168–207 ms |

70 lượt mở/đóng: ảnh desktop và ảnh chụp được thu hồi hết (54/54 đếm được ở lượt 40), RSS 442 → 445 MB.

## 9. Window Sizing

Code ở `src/windowSizing/`, trang cài đặt "Window Sizing" trong prefs của module. `extension.js` khởi động nó trong `try/catch` riêng, giống Windows FX. Mặc định **không đổi gì** so với GNOME (`resize-center` = `off`, `resize-speed` = 100).

### 9.1 Cấu hình

| Key | Giá trị (mặc định) | Việc |
|---|---|---|
| `resize-center` | `off` / `always` / `key` (`off`) | kéo một cạnh thì cạnh đối diện cũng dịch chuyển, cửa sổ giữ nguyên tâm |
| `resize-center-key` | `ctrl` / `alt` / `super` (`alt`) | phím giữ khi `resize-center` là `key`. Không có Shift: giữ Shift lúc kéo cạnh thì chính Mutter hút cạnh vào mép màn hình (đo ở stock: 900 px rộng nhảy thẳng lên 1420 ở bước đầu) |
| `resize-speed` | 25..400 % (100) | cửa sổ lớn lên bao nhiêu cho mỗi quãng con trỏ di chuyển; 100 là của GNOME |

Nhóm "GNOME" trên cùng trang chỉ gom ba key của chính GNOME cho tiện: `org.gnome.mutter attach-modal-dialogs`, `org.gnome.desktop.wm.preferences resize-with-right-button` và `mouse-button-modifier`.

| File | Việc |
|---|---|
| `resizeGeometry.js` | toán thuần, có unit test: cửa sổ mới kích thước này thì đặt ở đâu để giữ tâm (không rời vùng làm việc của mọi màn hình), loại grab-op nào là resize/bàn phím, một bước chỉnh độ nhạy (`boostStep`) |
| `windowSizing.js` | theo `grab-op-begin`/`grab-op-end` của display, chỉ trong lúc kéo cạnh/góc |
| `pointerSpeed.js` | thay đổi độ nhạy: mỗi khung hình bù thêm (hệ số − 1) lần quãng con trỏ vừa đi, bằng con trỏ ảo |
| `prefsPage.js` | trang cài đặt |

### 9.2 Vì sao cửa sổ cài đặt của extension co giãn cả hai phía

Không phải lỗi của extension: Mutter giữ **hộp thoại modal gắn với cửa sổ cha** (`attach-modal-dialogs`, mặc định bật) luôn ở giữa cửa sổ cha, nên kéo một cạnh thì cạnh kia dịch ngược lại. Đã kiểm lại bằng shell headless không có extension nào: hộp thoại GTK4 modal, kéo cạnh E +100 px cho `dx −50, dw +100`; cửa sổ thường chỉ đổi một phía. Window Sizing dùng lại đúng hành vi đó cho mọi cửa sổ khi người dùng muốn; tắt `attach-modal-dialogs` thì hộp thoại co giãn như cửa sổ thường.

### 9.3 Cách làm và những chỗ phải tránh

- **Giữ tâm = đặt lại vị trí sau khi Mutter đã đổi kích thước.** `window.move_frame` chạy ngay trong `size-changed`, trước khi khung hình tiếp theo được vẽ, và chỉ đổi vị trí nên không phải hỏi lại ứng dụng. Đo bằng `after-paint` (shell headless, kéo cạnh E +100 px): 0/24 khung hình lệch tâm khi bật, 21/24 khi tắt.
- **Không dùng `Meta.ExternalConstraint`.** Giao diện này có trong Mutter 50, nhưng gjs trả `info.new_rect` là bản sao và không cho gán (`Writing field Meta.ExternalConstraintInfo.new_rect is not supported`), typelib cũng không có `set_rect`. Gọi được `vfunc_constrain` nhưng không ghi lại được hình chữ nhật.
- **Loại grab-op tính theo bit, không theo danh sách tên.** Op là tập bit (cạnh nào, bàn phím, "unconstrained"). Super + chuột phải (mặc định của Mutter) cho op `RESIZING_SE | 0x400` = 0x6401, không nằm trong các tên `RESIZING_*`; Alt+F8 bắt đầu bằng 0x701 (`KEYBOARD_RESIZING_UNKNOWN` kèm bit unconstrained). Bản đầu so với tập tên nên bỏ sót cả hai (đo bằng log `grab-op-begin`), `grabOpKinds()` giờ lấy mặt nạ bit từ chính `Meta.GrabOp`.
- **Chỉ chạy trong lúc kéo.** Cửa sổ đã phóng to, tile, toàn màn hình hoặc không cho đổi kích thước thì không đụng tới; resize bằng bàn phím không đổi độ nhạy (không có con trỏ).
- **Độ nhạy không nghe được sự kiện chuột.** Trong lúc kéo, Mutter đưa sự kiện cho grab của nó, nên `captured-event`/`event`/`motion-event` của stage không nhận được gì (đo: chỉ `before-update`/`after-update` chạy). `pointerSpeed.js` đọc `global.get_pointer()` ở `before-update`, bù bằng `notify_relative_motion` của con trỏ ảo, chặn trong màn hình đang chứa con trỏ (Mutter chặn con trỏ ở mép màn hình, bù quá thì vị trí dự đoán sai). Mỗi màn hình có đồng hồ khung hình riêng nên stage có thể cập nhật hai lần liền mà chưa kịp xử lý sự kiện giữa hai lần: con trỏ còn nguyên chỗ cũ sau khi vừa gửi một bước thì `boostStep` chờ, không coi đó là người dùng kéo lùi (lỗi này đo được ở hai màn hình 300 %: con trỏ giật lùi 10 px, 2/150 khung). Đo: hệ số 200 % cho `dw +200`, 50 % cho `dw +50` khi con trỏ đi 100 px; 200 % + giữ tâm cho `dx −100, dw +200`; kéo chậm 1 px/khung từ 25 % đến 400 % lệch không quá 2 px trên 100 px.
- **Vùng bắt cạnh dày/mỏng hơn không làm được.** Trên Wayland, cửa sổ GTK4/libadwaita tự vẽ viền và tự quyết vùng kéo; compositor chỉ nhận yêu cầu `resize` từ ứng dụng. Mutter có key `draggable-border-width`; tác dụng của nó với cửa sổ Wayland tự vẽ viền **chưa kiểm chứng**, nên trang không cung cấp.

### 9.4 Giới hạn đã biết

- **Khung hình cuối trước lúc nhả chuột không được nhân độ nhạy** (vài px là cùng). Cảm ứng/bút không được nhân. Resize bằng bàn phím giữ nguyên. Độ nhạy của lần kéo đang chạy giữ nguyên nếu đổi cấu hình giữa chừng.
- [Inference] Người dùng kéo lùi đúng bằng phần vừa bù trong cùng một khung hình thì bị bỏ sót một khung (không phân biệt được với "sự kiện chưa được xử lý").
- **Phím trùng `mouse-button-modifier`** (mặc định Super): giữ từ trước khi kéo thì Mutter hiểu là kéo-di chuyển/kéo bằng chuột phải, nên phải nhấn **sau khi** đã bắt đầu kéo cạnh. Trang cài đặt có ghi chú này.
- **Giữ phím giữa chừng**: các khung trước lúc nhấn là một phía (đúng ý), từ lúc nhấn là giữ tâm. **Nhả phím giữa chừng**: cạnh trái giữ chỗ vừa có, bề rộng theo con trỏ tiếp.
- **Escape giữa lúc kéo**: kết quả giống hệt stock (Mutter tự trả vị trí về lúc bắt đầu sau tín hiệu của module, kích thước giữ khung hình cuối). Thử đặt lại vị trí ở `grab-op-end` không có tác dụng vì Mutter đặt lại sau đó.
- **Cửa sổ X11 (Xwayland)**: Mutter vẫn vẽ buffer cũ cho đến khi ứng dụng vẽ xong kích thước mới, nên frame rect đã đổi mà hình vẽ chậm một khung. Đo hình vẽ thật (actor): tâm lệch tối đa 0,5 px mọi khung. Đo bằng frame rect thì sai (tưởng lệch ở 1/3 số khung).
- Cửa sổ không rời vùng làm việc **gộp của mọi màn hình** (trước đây chỉ màn hình chứa điểm bắt đầu kéo).
- **Chưa kiểm**: máy thật (eDP 240 Hz, ba màn hình khác tần số quét), chuột thật (gia tốc libinput; [Inference] đã áp trước `get_pointer`, độ nhạy nhân lên trên nó), cảm ứng, ứng dụng Java/IntelliJ, Electron, Wine; scale phân số chỉ thử 1,3333 trên màn hình ảo.
- Triệu chứng "render bị dãn khi kéo cạnh trên" của báo cáo ban đầu **không tái hiện được**; chỉ đo được và đã sửa lũ cảnh báo allocation của square-corners (liên hệ giữa hai điều này là [Inference]).

### 9.5 Kiểm thử và đo (shell headless, cấu hình thật của người dùng, cả bộ extension bật)

Mọi ca chạy bằng con trỏ ảo (chuyển động tương đối) trong gnome-shell headless; hình vẽ đo bằng `after-paint`, vị trí actor, không phải chỉ frame rect. Mỗi lần chạy kiểm `grab-op-begin` = `grab-op-end` và không có `JS ERROR` của module.

| Nhóm ca | Kết quả |
|---|---|
| Cạnh E/W/N/S và 4 góc, to ra và nhỏ đi, giữ tâm; `off` = stock một phía | 18/18, 0 khung lệch tâm |
| Chạm kích thước tối thiểu của cửa sổ (4 hướng) | 4/4: tâm giữ, không nhỏ hơn tối thiểu |
| Chạm mép vùng làm việc, to hơn màn hình | 5/5 nằm trong vùng làm việc |
| Phím: Ctrl/Alt/Super, đúng/sai/không giữ, nhấn/nhả giữa chừng, `off`+phím, `always`, Super + chuột phải (giữ tâm và `off`) | 11/11 |
| Độ nhạy 25/50/100/150/200/400 % (cạnh E và góc SW), kết hợp giữ tâm và chế độ phím | 14/14 đúng từng px |
| Kéo chậm 1 px/khung: 25/50/75/125/150/200/333/400 %, đi tới đi lui 200 % | 9/9 (lệch ≤ 2 px/100 px) |
| Alt+F8 + phím mũi tên (4 biến thể) | 1/1: giữ tâm khi bật, bỏ qua độ nhạy |
| Escape; tắt module giữa lúc kéo, bật lại; đổi cấu hình giữa lúc kéo | 4/4, không lỗi |
| Cửa sổ tile, phóng to | 2/2: không bị đụng |
| Hộp thoại modal gắn với cửa sổ cha | 2/2: giữ nguyên hành vi của Mutter |
| Hai màn hình, kéo qua đường biên, 200 % và 300 % | 2/2 (sau khi sửa lỗi giật lùi) |
| Ứng dụng thật: Nautilus, Ptyxis, Tk (X11), 13 ca mỗi ứng dụng, kéo cạnh và Super + chuột phải | 39/39 |
| Scale 1,3333 (kéo chậm, ma trận, độ nhạy) | 41/41 |
| Ngẫu nhiên 3 seed (80 + 80 + 100 lần kéo: cạnh, góc, phím, độ nhạy, Escape) | 0 lỗi |
| Ma trận cuối cùng chạy lại trên mã đã chốt | 68/68 + fuzz 100/100 + modal 2/2 + hai màn hình 2/2 |

Hiệu năng (cửa sổ GTK4, kéo 300 px ≈ 120 khung, 60 Hz, CPU luồng chính; `off/100` = module nạp nhưng tắt tính năng, là mốc so sánh):

| Biến thể | CPU/khung (2 lượt) | `_centerStep` | `_poll` |
|---|---|---|---|
| `off`, 100 % | 4,4 / 3,8 ms | — | — |
| `always`, 100 % | 4,1 / 3,7 ms | 365 / 325 µs | — |
| `off`, 200 % | 4,0 / 3,7 ms | — | 70 / 63 µs |
| `always`, 200 % | 3,7 / 3,6 ms | 316 / 302 µs | 58 / 54 µs |
| `key`, giữ phím | 4,2 / 4,7 ms | 373 / 394 µs | — |
| `key`, không giữ | 3,6 / 4,2 ms | 16 / 21 µs | — |

CPU mỗi khung nằm trong nhiễu đo (±0,5 ms) so với mốc so sánh; khoảng cách giữa hai khung vẽ giữ 16,7 ms (p50), 3–7 khung quá 25 ms trên 120 ở **mọi** biến thể kể cả `off` (khung đầu của lần kéo). `_centerStep` ~0,3 ms phần lớn là `move_frame` của Mutter; không giữ phím thì chỉ ~20 µs. Mỗi lần kéo `begin` 0,2–1,3 ms, `end` 0,1–0,4 ms. Chưa đo CPU của stock không có bộ extension.

Rò rỉ (30 lần tắt/bật module, mỗi lần một lần kéo, `System.gc()` mỗi 10 lần): `WindowSizing` tạo 31, giải phóng 30 (một cái còn sống); con trỏ ảo tạo 30, giải phóng 30; số handler `grab-op-begin`/`grab-op-end` trên display và `size-changed` trên cửa sổ không đổi (3/3/3 ở lần 10, 20, 30); handler `before-update` của stage về 0 sau mỗi lần kéo; RSS cả shell 373 → 394 → 379 MB, không có xu hướng tăng. Số 3 là tổng mọi module và driver kiểm thử, chưa tách theo module.

## 10. Custom Picker

Hộp thoại mở/lưu file riêng, thay hộp thoại của GNOME cho các app hỏi qua `xdg-desktop-portal`. Code: `lib/filePicker/`, tiến trình chạy `tools/portal-picker/picker.js` (được D-Bus gọi lên khi cần, **không** chạy trong GNOME Shell), trang cài đặt `src/customPicker/prefsPage.js`, schema `…extensions.custom-picker`.

### 10.1 Bật và tắt

Không có khóa `enabled`: bật/tắt là việc `picker-ctl.sh` cài hay gỡ cấu hình portal. Tắt cả module Window Application Manager **không** tắt picker.

| Trong trang cài đặt | Lệnh tương đương |
|---|---|
| Use the Custom File Picker → Apply Now | `picker-ctl.sh enable` / `disable` (khởi động lại `xdg-desktop-portal`, đang chia sẻ hoặc ghi màn hình qua portal sẽ dừng) |
| … → At Next Login | `enable --later` / `disable --later` |
| GTK Apps Too | `force-gtk on` / `off` (có hiệu lực từ lần đăng nhập sau) |
| Status | `status` |

`enable` chạy `picker.js --check` trước; picker không khởi động được thì không cài gì. Nút **Test** gửi một yêu cầu `OpenFile` thật qua portal và xem `requests.log` có thêm dòng không.

### 10.2 Cấu hình

`start-in` / `start-folder` (thư mục app yêu cầu luôn được ưu tiên), `remember-view`, `window-width` / `window-height`, `view`, `sort-column`, `sort-descending`, `folders-first`, `columns`, `grid-icon-size`, `grid-captions`, `show-hidden`, `thumbnails`, `search-subfolders`, `show-recent`, `show-recent-folders`. Picker đọc cấu hình mỗi lần mở hộp thoại; hộp thoại đang mở không đổi.

### 10.3 Kiểm thử

`tools/portal-picker/test.sh` chạy trên D-Bus, HOME và X server riêng, không đụng phiên đang dùng.
