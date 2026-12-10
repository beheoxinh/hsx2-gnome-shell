# Keyboard Shortcut: phím tắt nhanh cho GNOME trong GCM

Ngày: 2026-12-10. Trạng thái: người dùng đã duyệt ngày 2026-12-10.

## 1. Mục đích

Người dùng muốn thêm trang **Keyboard Shortcut** vào module Gnome Customizer
Manager (GCM). Trang có 4 tùy chọn phím tắt:

1. Caps Lock chuyển bộ gõ. Shift+Caps Lock bật/tắt Caps Lock gốc.
2. Ctrl+Shift chuyển bộ gõ (tùy chọn thứ hai).
3. Một phím do người dùng chọn mở khung chụp màn hình theo vùng.
4. Phím Super mở app grid thay vì overview.

Yêu cầu cốt lõi, theo lời người dùng: chỉ cần bật là 2 tùy chọn chuyển bộ gõ
có hiệu lực. Tính năng phải tự dọn mọi phím tắt trùng và mọi cấu hình xung đột,
để 2 tùy chọn đó chắc chắn hoạt động.

Máy dùng 2 bộ gõ IBus: `KtelexUs` (tiếng Anh) và `KTelex` (tiếng Việt). Người
dùng quen kiểu Unikey trên Windows.

## 2. Mục tiêu, ngoài phạm vi, phản mục tiêu

**Mục tiêu**

- G1. Bật switch là tùy chọn có hiệu lực ngay, không cần đăng xuất. Tính năng
  tự gỡ mọi xung đột đã biết (mục 5.3).
- G2. Trong lúc tùy chọn đang bật, nếu có thứ khác thêm lại một xung đột (ví
  dụ GNOME Settings ghi lại `xkb-options`), tính năng gỡ lại xung đột đó.
- G3. Tắt switch trả các cấu hình về như trước khi bật. Tính năng chỉ hoàn tác
  phần nó đã sửa. Thay đổi khác của người dùng trong lúc đó được giữ.
- G4. Mỗi tùy chọn có dòng trạng thái: "Đang hoạt động", hoặc "Không hoạt
  động: <lý do>". Dòng trạng thái kèm danh sách cấu hình đã sửa.
- G5. Ctrl+Shift chạy kiểu Unikey:
  - chuyển bộ gõ khi nhả Ctrl+Shift, với điều kiện không có phím nào khác được
    bấm xen giữa;
  - Ctrl+Shift+C, Ctrl+Shift+T, Ctrl+Shift+V và các tổ hợp tương tự vẫn đến
    app như cũ, không chuyển bộ gõ;
  - chạy trong mọi app: GTK, Qt, X11 (XWayland), Electron.
- G6. Caps Lock và Ctrl+Shift dùng được cùng lúc.

**Ngoài phạm vi**

- Không ghi setting của IBus. Không đổi engine IBus/KTelex.
- Không làm trình sửa phím tắt tổng quát. Chỉ có 4 tùy chọn trên.
- Không làm bộ gõ riêng cho từng cửa sổ.

**Phản mục tiêu** (tính năng chạy nhưng vẫn là thất bại nếu có điều sau)

- A1. Nuốt hoặc làm chậm phím mà app cần. Ví dụ: app không nhận Ctrl+Shift+C.
- A2. Chuyển bộ gõ khi người dùng bấm Ctrl+Shift+<phím>.
- A3. Tốn CPU lúc máy rảnh: không timer, không polling (AGENT.md §5.1).
- A4. Tắt switch xong mà cấu hình của người dùng vẫn bị đổi, hoặc mất thay đổi
  người dùng tự làm trong lúc switch đang bật.

## 3. Ràng buộc

- GNOME Shell 50.6, mutter 50.6, xkeyboard-config 2.47, IBus 1.5.34, Wayland.
- AGENT.md:
  - §5.1: không tốn chi phí lúc idle;
  - §5.2: mọi handler, watch và keybinding phải được gỡ khi disable;
  - §1.2 luật 2: tên key GSettings không trùng giữa các schema id.
- Suite không có `unlock-dialog` trong `session-modes` (AGENT.md §2.1, cố ý).
  GNOME gọi `disable()` khi khóa và `enable()` khi mở khóa. Hệ quả:
  - phần runtime (bộ dò Ctrl+Shift, Super, phím chụp vùng) không chạy ở màn
    hình khóa và màn hình mở khóa. Caps Lock vẫn chuyển bộ gõ ở đó, vì đó là
    setting xkb của GNOME;
  - `enable()` chạy ở mỗi lần mở khóa. Bước áp dụng lúc enable chỉ đọc
    setting; khi không có xung đột, bước này không ghi gì. Builder xếp bước này
    vào hàng đợi lượt chung `lib/turns.js`, như các subsystem khác lúc unlock.
- Không sudo. Mọi thay đổi chỉ nằm trong user và đảo ngược được.

## 4. Các phương án đã cân nhắc

### 4.1 Ctrl+Shift kiểu Unikey (người dùng chọn kiểu Unikey; cách làm là quyết định của người viết doc)

| Phương án | Cách làm | Đánh đổi | Kết luận |
|---|---|---|---|
| A. Keybinding mutter làm "chuông báo" + idle watch | Đăng ký keybinding mutter trên tổ hợp phím bổ trợ (`<Control>Shift_L`…). Hook signal `filter-keybinding` của ShellWM để biết lúc tổ hợp vừa được bấm, rồi trả `true` để phím vẫn đi tiếp tới app. Sau đó một user-active watch của idle monitor báo sự kiện input kế tiếp. `Clutter.get_current_event()` cho biết sự kiện đó là gì. | Chạy ở tầng compositor nên mọi app đều được. Không nuốt phím. Chỉ chạy khi đang giữ Ctrl+Shift. Dựa vào thứ tự xử lý sự kiện của mutter 50: bản GNOME sau có thể đổi. | **Chọn** |
| B. Lọc phím trong input method của shell (`misc/inputMethod.js`) | Monkey-patch `vfunc_filter_key_event`. | Chỉ thấy phím của app gõ qua text-input của Wayland. Không thấy app X11 (ví dụ IntelliJ) và app Qt nói chuyện trực tiếp với IBus (`QT_IM_MODULE=ibus`). | Loại: không đạt G5 |
| C. Tùy chọn xkb `grp:ctrl_shift_toggle` | mutter tự chuyển ở `process_iso_next_group`. | Chuyển ngay lúc bấm, nên Ctrl+Shift+C cũng chuyển bộ gõ. | Loại: phạm A2 |
| D. D-Bus `org.freedesktop.a11y.KeyboardMonitor` | Theo dõi mọi phím qua D-Bus. | mutter chỉ cho các bus name trong allowlist (Orca). Mọi phím, kể cả mật khẩu, đi qua session bus. | Loại: phải giả danh Orca, rủi ro riêng tư |

**Bằng chứng cho A.** Spike chạy trên testbed cô lập ngày 2026-12-10, dùng
virtual keyboard. File spike: `/tmp/claude-1000/s/017278429852/scratchpad/kbspike/spike2.js`
(file tạm). Kết quả:

| Tình huống | Kết quả | Đúng ý? |
|---|---|---|
| Ctrl↓ Shift↓ Shift↑ Ctrl↑ | chuyển | ✔ |
| Ctrl↓ Shift↓ C↓ C↑ Shift↑ Ctrl↑ | không chuyển | ✔ |
| Shift↓ Ctrl↓ Ctrl↑ Shift↑ | chuyển | ✔ |
| Ctrl↓ RShift↓ Ctrl↑ RShift↑ | chuyển | ✔ |
| giữ Ctrl+Shift 1,2 s rồi nhả | chuyển (phím bổ trợ không autorepeat) | ✔ |
| chuột di chuyển trong lúc giữ | chuyển (bỏ qua chuyển động chuột) | ✔ |
| Caps Lock với `grp:caps_toggle` | chuyển | ✔ |
| Shift+Caps Lock, 2 lần | Caps Lock bật rồi tắt, không chuyển | ✔ |
| chỉ Ctrl | không làm gì | ✔ |
| Ctrl+Alt+Shift | không chuyển | ✔ |
| handler của keybinding | không lần nào chạy (phím không bị nuốt) | ✔ |

Spike còn cho thấy 3 điều:

- mutter 50 phát thêm sự kiện `KEY_STATE` (type 28) sau mỗi phím bổ trợ. Bộ dò
  phải bỏ qua sự kiện này.
- Event có trạng thái modifier của lúc trước khi bấm phím đó. Đây là FACT, đọc
  từ `meta_seat_impl_notify_key_in_impl`. Vì vậy `<Control>Shift_L` khớp đúng
  lúc bấm Shift trong khi đang giữ Ctrl.
- Mask của keybinding phải khớp chính xác. Vì vậy Ctrl+Alt+Shift không khớp.

**Gate IBus thật (đạt, 2026-12-10).** Cấu hình testbed:

- `ibus-daemon` thật, với 2 nguồn `ibus:xkb:us::eng` và `ibus:xkb:de::deu`.
  Đây là engine có sẵn của IBus; Ktelex không chạy;
- một client GTK4 Wayland có ô nhập đang focus, nên text-input bật và mọi phím
  đi qua IBus;
- run `run-KB-ibus`, file chunk `gate.js` (file tạm).

Kết quả (FACT):

- Mọi sự kiện kích hoạt bộ dò mang cờ `FLAG_INPUT_METHOD`, tức là phím đã đi
  qua IBus rồi được forward lại. Mỗi phím có đúng một lượt gọi IBus.
- Tình huống A–K cho kết quả giống spike. Handler của keybinding không chạy
  lần nào.
- Client nhận đủ phím:
  - Ctrl+Shift+C: client nhận `P C state=5` (Ctrl+Shift), bộ gõ không chuyển;
  - gõ `a`: ô nhập có chữ "a";
  - không phím Ctrl hay Shift nào bị mất.
- Bấm Ctrl+Shift nhanh, 15 ms giữa các phím: vẫn chuyển.
- Caps Lock chuyển bộ gõ. Shift+Caps Lock bật/tắt Caps Lock.
- Kiểm tra bảo vệ: số thiết bị `/dev/input` không đổi (35), Ktelex thật vẫn là
  1 tiến trình, mtime dconf thật không đổi, phiên thật không bị khóa.

**Còn lại cho máy thật:** hành vi riêng của engine Ktelex, ví dụ engine giữ lại
phím thứ ba (mục 5.5, giới hạn đã biết). Mục 7 kiểm tra điều này sau khi
đăng nhập lại.

### 4.2 Ba tùy chọn còn lại

Mỗi tùy chọn có một cách hợp lý, các cách khác không hợp:

- Caps Lock: dùng tùy chọn xkb `grp:caps_toggle`. FACT trong `symbols/group`:
  `key <CAPS> {[ ISO_Next_Group, Caps_Lock ]}`, nên Shift+Caps cho ra
  `Caps_Lock`. mutter xử lý `ISO_Next_Group` ngay trong compositor, nên mọi app
  đều được. Spike đã xác nhận cả hai hành vi.
- Super: chặn handler `overlay-key` gốc rồi gắn handler riêng. Đây là cùng cơ
  chế GCM và Alt-Tab đang dùng.
- Chụp vùng: dùng keybinding riêng của GCM. Handler mở `Main.screenshotUI` với
  nút Selection được chọn sẵn.

## 5. Thiết kế

### 5.1 Thành phần

| Thành phần | Chạy ở | Việc |
|---|---|---|
| `subsystems/keyboard/rules.js` | cả hai, gjs trần | Hàm thuần, không import Gio: làm sạch `xkb-options`, chuẩn hóa accelerator, tìm xung đột, máy trạng thái của bộ dò Ctrl+Shift |
| `subsystems/keyboard/` (phần shell) | gnome-shell | runtime của 4 tùy chọn; áp dụng, giữ và hoàn tác cấu hình; ghi trạng thái |
| trang prefs "Keyboard Shortcut" | prefs | 4 switch, nút chọn phím, dòng trạng thái, danh sách cấu hình đã sửa |
| engine snapshot của Optimize (`subsystems/optimize/actions.js`) | shell | dùng lại để ghi trước (write-ahead) và hoàn tác, với key snapshot riêng `keyboard-snapshot` |

**Ai ghi cấu hình (quyết định của người viết doc).** Chỉ phần shell ghi.
Prefs chỉ bật/tắt các key boolean của GCM. Có 3 lý do:

- G2 cần một tiến trình luôn chạy để thấy xung đột mới;
- chỉ có một nơi ghi thì không có race giữa prefs và shell;
- tắt switch lúc shell không chạy vẫn hoàn tác được: lần enable sau, shell thấy
  switch đã tắt mà snapshot còn mục, và hoàn tác các mục đó.

### 5.2 Key mới trong schema GCM

Mọi key mang tiền tố `keyboard-`, để không trùng tên với schema khác (luật 2).

| Key | Kiểu | Mặc định | Hiện ở prefs |
|---|---|---|---|
| `keyboard-caps-switch` | b | false | có |
| `keyboard-ctrl-shift-switch` | b | false | có |
| `keyboard-ctrl-shift-arm` | as | `['<Control>Shift_L','<Control>Shift_R','<Shift>Control_L','<Shift>Control_R']` | không (nội bộ) |
| `keyboard-area-screenshot` | b | false | có |
| `keyboard-area-screenshot-key` | as | `['<Shift><Super>s']` | có (nút chọn phím) |
| `keyboard-super-appgrid` | b | false | có |
| `keyboard-snapshot` | s | `''` | không |
| `keyboard-status` | s | `''` | không (shell ghi, prefs đọc) |

### 5.3 Xung đột được gỡ, theo từng tùy chọn

**Caps Lock** (`org.gnome.desktop.input-sources xkb-options`):

- Phải có `grp:caps_toggle`, và đó phải là tùy chọn `grp:` duy nhất. Lý do:
  `prefs.c` của mutter chỉ đọc tùy chọn `grp:` đầu tiên (FACT). Một tùy chọn
  `grp:` khác đứng trước sẽ thắng Caps Lock; đứng sau thì không có tác dụng.
  Vì vậy khi Caps Lock bật, mọi tùy chọn `grp:` khác bị gỡ, kể cả tùy chọn
  cần Alt như `grp:alt_shift_toggle`.
- Gỡ 32 tùy chọn khác cùng định nghĩa lại phím `<CAPS>`. Danh sách lấy từ
  xkeyboard-config 2.47:
  - `caps:backspace caps:capslock caps:ctrl_modifier caps:ctrl_shifted_capslock caps:escape caps:escape_shifted_capslock caps:escape_shifted_compose caps:hyper caps:menu caps:none caps:numlock caps:return caps:shiftlock caps:super caps:swapescape`
  - `compose:caps compose:caps-altgr`
  - `ctrl:grouptoggle_capscontrol ctrl:hyper_capscontrol ctrl:nocaps ctrl:swapcaps ctrl:swapcaps_and_switch_layout ctrl:swapcaps_hyper`
  - `grp:alt_caps_toggle grp:caps_select grp:caps_switch grp:shift_caps_switch grp:shift_caps_toggle`
  - `lv3:caps_switch lv3:caps_switch_capslock_with_ctrl lv3:caps_switch_latch lv5:caps_switch`
- Giữ các tùy chọn chỉ đổi `types`, ví dụ `caps:internal_nocancel` đang có trên
  máy. Các tùy chọn này không định nghĩa lại `<CAPS>`.
- Trong các schema keybinding (danh sách ở dưới), gỡ mọi accelerator mà keysym
  chính là `Caps_Lock` hoặc `ISO_Next_Group`.

**Ctrl+Shift:**

- Gỡ 13 tùy chọn đặt keysym chuyển group lên Ctrl hoặc Shift mà không cần
  phím thứ ba. Nếu giữ lại, bộ gõ sẽ chuyển 2 lần, hoặc chuyển lúc bấm (A2).
  Danh sách lấy từ xkeyboard-config 2.47:
  - `grp:ctrl_shift_toggle grp:ctrl_shift_toggle_bidir grp:lctrl_lshift_toggle grp:ctrls_toggle`
  - `grp:lctrl_toggle grp:rctrl_toggle grp:lshift_toggle grp:rshift_toggle`
  - `grp:ctrl_select grp:lctrl_rctrl_switch grp:rctrl_switch`
  - `ctrl:grouptoggle_capscontrol ctrl:swapcaps_and_switch_layout` (2 tùy
    chọn này cũng nằm trong danh sách của Caps Lock)
- Khi chỉ Ctrl+Shift bật (Caps Lock tắt), giữ các tùy chọn cần thêm Alt, như
  `grp:alt_shift_toggle`. Chúng không kích hoạt khi chỉ giữ Ctrl+Shift. Khi
  Caps Lock cũng bật, quy tắc của Caps Lock gỡ chúng.
- Gỡ mọi keybinding có accelerator trùng với một accelerator trong
  `keyboard-ctrl-shift-arm`.

**Super → app grid:**

- `org.gnome.mutter overlay-key` phải khác rỗng. Nếu đang rỗng, ghi `'Super'`.
  Alt-Tab có thể để lại `''` sau một lần crash (FACT trong `inputHandler.js`).
- `super-key-mode` của Alt-Tab phải là 1 (mặc định). Giá trị khác làm Alt-Tab
  chặn handler `overlay-key` gốc và gắn handler riêng
  (`_updateOverlayKeyHandler`). Nếu giá trị khác 1, shell ghi 1, có bản ghi
  hoàn tác trong snapshot. Tắt switch thì trả giá trị cũ. Đây là lần ghi
  sang setting của module khác; người dùng đã chọn điều này (mục 6).
- 2 dòng cũ trong nhóm "Super key" của GCM ("Super opens the overview", "Press
  Super twice for the app grid") bị làm mờ trong prefs. Phần runtime của 2
  dòng này nhường quyền. Không ghi gì vào 2 key đó.

**Phím chụp vùng:** gỡ accelerator người dùng chọn khỏi mọi keybinding khác.

**Danh sách schema keybinding cần quét:**

- `org.gnome.desktop.wm.keybindings`, `org.gnome.shell.keybindings`,
  `org.gnome.mutter.keybindings`, `org.gnome.mutter.wayland.keybindings`,
  `org.gnome.settings-daemon.plugins.media-keys`;
- các custom keybinding: key `binding` của schema relocatable
  `…media-keys.custom-keybinding`, tại các path liệt kê trong
  `custom-keybindings`;
- mọi key kiểu `as` trong schema của các module trong suite mà giá trị là
  accelerator. Cách tìm: liệt kê key của từng schema
  (`Gio.SettingsSchema.list_keys`), không dùng danh sách tên viết tay. Tên
  ghép lúc chạy, như `app-hotkey-1`…`app-hotkey-10` của dash-to-panel, vẫn là
  key có sẵn trong schema, nên cách này không bỏ sót.

Xung đột nằm trong key của module khác trong suite cũng được gỡ, có bản ghi
hoàn tác, và hiện trong danh sách "đã sửa". Căn cứ: người dùng yêu cầu dọn
"toàn bộ" phím trùng.

So sánh dùng accelerator đã chuẩn hóa:

- coi `<Ctrl>`, `<Control>` và `<Primary>` là một;
- tương tự cho `<Super>`/`<Mod4>` và `<Alt>`/`<Mod1>`;
- không phân biệt thứ tự modifier;
- không phân biệt hoa thường của chữ cái.

**IBus.** Chỉ đọc `org.freedesktop.ibus.general.hotkey triggers`, không ghi.
Nếu trigger trùng Caps Lock hoặc Ctrl+Shift, dòng trạng thái báo "có thể
xung đột", kèm cách tự sửa. Máy hiện tại có `['<Super>space']`, không trùng.

**Ít hơn 2 bộ gõ:** cả 2 tùy chọn chuyển bộ gõ báo "Không hoạt động: cần ít
nhất 2 bộ gõ". Không tự thêm bộ gõ.

### 5.4 Áp dụng, giữ và hoàn tác

- **Bật switch.** Shell tính danh sách xung đột rồi gỡ từng xung đột. Trước
  mỗi lần ghi, shell lưu bản ghi hoàn tác vào `keyboard-snapshot`.
- **Hoàn tác chỉ phần tính năng đã sửa (G3, A4).** Với key danh sách (`as`),
  bản ghi lưu các phần tử đã gỡ và các phần tử đã thêm. Khi hoàn tác:
  - thêm lại phần tử đã gỡ, nếu nó chưa có;
  - bỏ phần tử đã thêm, nếu nó vẫn còn;
  - giữ nguyên các phần tử khác.

  Với key đơn (overlay-key, super-key-mode, `binding` của custom keybinding):
  dùng kind `gsetting` sẵn có, gồm prior và `userSet`. Engine cần thêm một kind
  mới cho key danh sách. Ngữ nghĩa của kind này như trên.
- **Giữ (G2).** Khi một tùy chọn đang bật, shell nghe `changed::` trên đúng các
  key liên quan. Không có timer. Khi xuất hiện xung đột mới, shell gỡ nó và ghi
  thêm vào snapshot. Shell không phản ứng với chính lần ghi của nó.
- **Tắt switch.** Shell hoàn tác các mục của tùy chọn đó. Nếu hoàn tác lỗi,
  shell giữ mục trong snapshot và báo lỗi. Đây là cách sửa I1 của Optimize.
- **Hai tùy chọn cùng sửa một key** (Caps và Ctrl+Shift cùng sửa
  `xkb-options`): mỗi tùy chọn có mục riêng trong snapshot. Tắt một tùy chọn
  không hoàn tác phần của tùy chọn còn lại. Ví dụ: tắt Caps thì không thêm lại
  `grp:ctrl_shift_toggle` khi Ctrl+Shift vẫn đang bật.
- **Enable của shell.** Với mỗi tùy chọn:
  - đang bật → áp dụng (idempotent: không có xung đột thì không ghi gì);
  - đang tắt mà snapshot còn mục → hoàn tác.
- **Disable của shell.** Gỡ runtime: keybinding, handler, watch; unblock handler
  `overlay-key` gốc. Cấu hình đã ghi được giữ, giống Optimize. Ví dụ Caps Lock
  vẫn chuyển bộ gõ, vì đó chỉ là một setting GNOME.

### 5.5 Runtime trong shell

**Bộ dò Ctrl+Shift** (phương án A):

1. Đăng ký keybinding `keyboard-ctrl-shift-arm` với `Main.wm.addKeybinding`, mode
   `ALL & ~(LOGIN_SCREEN | LOCK_SCREEN | UNLOCK_SCREEN)`. Suite đã disable ở
   màn hình khóa (mục 3). Mode này còn tránh khoảng `LockChromeFade` giữ module
   sống trong lúc fade khóa.
2. Hook `global.window_manager` `filter-keybinding`. Với binding của mình:
   - nếu `Clutter.get_current_event()` là `KEY_PRESS` không lặp → **arm**, rồi
     đăng ký một user-active watch (nếu chưa có);
   - luôn trả `true`, để phím đi tiếp tới app.

   Với binding khác: trả `false` (không đụng).
3. Watch báo sự kiện kế tiếp. Máy trạng thái trong `rules.js` quyết định:

   | Sự kiện kế tiếp | Hành động |
   |---|---|
   | `KEY_STATE`, `MOTION`, sự kiện có cờ `REPEATED` | chờ tiếp (đăng ký watch mới) |
   | `KEY_PRESS` của Control_L/R hoặc Shift_L/R | chờ tiếp |
   | `KEY_RELEASE` của Control_L/R hoặc Shift_L/R | **chuyển bộ gõ**, về trạng thái nghỉ |
   | mọi thứ khác: phím khác, nút chuột, cuộn, chạm, `null` | hủy, về trạng thái nghỉ |

4. Chuyển bộ gõ giống hệt Caps Lock: chuyển sang bộ gõ kế tiếp theo thứ tự
   danh sách, như `InputSourceManager._modifiersSwitcher()` của shell (FACT,
   `ui/status/keyboard.js`).
5. Ở trạng thái nghỉ, không có watch, timer hay handler nào chạy, nên chi phí
   lúc idle là 0 (A3).

Giới hạn đã biết:

- FACT, đọc từ `process_event`: mutter bỏ qua mọi keybinding khi cửa sổ đang
  chặn phím tắt, ví dụ máy ảo hay remote desktop. Ở đó Ctrl+Shift không chuyển
  bộ gõ.
- INFERENCE, từ `meta_display_handle_event`: với app gõ qua text-input, phím
  vào IBus trước, rồi IBus forward lại. Bộ dò chỉ thấy phím đã được forward.
  Nếu engine IBus giữ lại phím thứ ba (không forward), ví dụ chữ C của
  Ctrl+Shift+C, bộ dò không thấy phím đó. Khi đó bộ dò sẽ chuyển bộ gõ lúc nhả.
  Engine thường trả lại phím có Ctrl. Mục 7 kiểm tra điều này trên máy thật.
- Bằng chứng gián tiếp cho đường forward: Caps Lock (`ISO_Next_Group`) cũng
  được xử lý trong `meta_keybindings_process_event`, sau bước text-input. Máy
  thật đang có `grp:caps_toggle`.

**Super → app grid.** Khi `keyboard-super-appgrid` bật:

- chặn handler `overlay-key` gốc của shell;
- gắn handler riêng: overview đang mở thì đóng; overview đang đóng thì
  `Main.overview.showApps()`;
- bỏ qua phím khi `stickykeys-enable` bật, như shell gốc.

`workspace-control` nhường quyền: gọi nhánh `forceOriginal` của
`#applyOverlayKey`. Builder sắp thứ tự sao cho chỉ một bên chặn hoặc unblock
handler gốc tại một thời điểm.

**Phím chụp vùng:**

- Đăng ký keybinding `keyboard-area-screenshot-key` với cờ `IGNORE_AUTOREPEAT`.
  Mode giống `show-screenshot-ui` nhưng bỏ màn hình khóa:
  `ALL & ~(LOGIN_SCREEN | LOCK_SCREEN | UNLOCK_SCREEN)`.
- Handler chọn sẵn Selection rồi mở `Main.screenshotUI`. Cách làm: đặt
  `_selectionButton.checked = true`. Đây là API nội bộ. Nếu thiếu, handler vẫn
  mở khung chụp, và trạng thái ghi "không chọn sẵn được vùng".
- Các tùy chọn GCM sẵn có của trang Screenshot vẫn áp dụng:
  `remove-preselected-box`, `screenshot-on-release`.

**Trạng thái.** Shell ghi `keyboard-status` (JSON) chỉ khi giá trị đổi. Mỗi
tùy chọn có các trường sau:

- `state`: `active`, `problem` hoặc `off`;
- `reason`;
- `changed`: danh sách cấu hình đã sửa, đọc từ snapshot.

### 5.6 Giao diện prefs

Thêm một mục mới ở sidebar của GCM: **Keyboard Shortcut** (icon
`input-keyboard-symbolic`). Chữ trên giao diện dùng tiếng Anh, như các trang
khác của GCM.

```
Keyboard Shortcut
┌ Input source switching ─────────────────────────────────────────┐
│ Caps Lock switches input source                          [ on ] │
│   Shift+Caps Lock turns Caps Lock on and off                    │
│   ● Active · changed: xkb-options (−grp:alt_shift_toggle)       │
│ Ctrl+Shift switches input source                         [ on ] │
│   Tap Ctrl+Shift and let go, like Unikey. Ctrl+Shift+key        │
│   shortcuts keep working                                        │
│   ● Active                                                      │
└─────────────────────────────────────────────────────────────────┘
┌ Screenshot ─────────────────────────────────────────────────────┐
│ Area screenshot key                    [Shift+Super+S]  [ off ] │
│   Opens the screenshot tool with Selection chosen               │
└─────────────────────────────────────────────────────────────────┘
┌ Super key ──────────────────────────────────────────────────────┐
│ Super opens the app grid                                 [ off ]│
│   Replaces the Super options in Overview & Workspaces and in    │
│   Alt-Tab while on                                              │
└─────────────────────────────────────────────────────────────────┘
```

- Nút chọn phím mở một dialog bắt tổ hợp phím (`Gtk.EventControllerKey`).
  Dialog có Esc để hủy và Backspace để xóa. Nếu suite đã có widget tương tự
  (dash-to-panel prefs, topbar clipboard prefs), dùng lại.
- Khi Super → app grid bật, 2 dòng "Super key" ở trang Overview & Workspaces
  bị mờ, kèm ghi chú "Managed by Keyboard Shortcut".
- Dòng trạng thái đọc `keyboard-status`. Nếu shell không ghi trạng thái (suite
  đang tắt), dòng trạng thái ghi "The shell side is not running".

### 5.7 Failsafe

- Mỗi tùy chọn chạy trong `try/catch` riêng. Một tùy chọn lỗi thì các tùy chọn
  khác vẫn chạy, và tùy chọn lỗi báo `problem`.
- Disable gỡ hết, kể cả khi enable chỉ chạy được nửa chừng (AGENT.md §5.2).
- Nếu `addKeybinding` trả về `Meta.KeyBindingAction.NONE`, trạng thái báo
  `problem`. Ví dụ: mutter từ chối accelerator.

## 6. Quyết định

### Người dùng đã quyết (2026-12-10)

- Ctrl+Shift chạy kiểu Unikey: nhả mới chuyển, không chuyển khi có phím khác
  xen giữa, chạy song song với Caps Lock.
- Super mở app grid của GNOME. Các dòng Super cũ của GCM và phần xử lý Super
  của Alt-Tab tắt khi tùy chọn này bật, và trở lại khi tắt.
- Phím chụp vùng mở khung chụp GNOME với Selection chọn sẵn. Người dùng tự
  chọn phím.
- Đường IBus thật được kiểm chứng trên testbed trước khi build (gate ở mục 7).

### Quyết định của người viết doc (người dùng đã duyệt cùng doc)

- Bộ dò Ctrl+Shift dùng phương án A (mục 4.1). Spike trên testbed đã kiểm
  chứng phương án này.
- Giữ xung đột đã gỡ trong lúc tùy chọn bật (G2), không chỉ gỡ một lần lúc bật.
  Căn cứ: người dùng muốn tính năng "control clear" mọi xung đột. Hệ quả: trong
  lúc switch bật, chỉnh `xkb-options` bằng GNOME Settings sẽ bị gỡ lại phần xung
  đột. Muốn dùng cấu hình khác thì tắt switch.
- Chỉ phần shell ghi cấu hình (mục 5.1).
- Ctrl+Shift không chạy ở màn hình khóa và màn hình mở khóa, vì suite disable
  ở đó (AGENT.md §2.1, người dùng đã giữ thiết kế này). Caps Lock vẫn chạy ở đó.
- Alt-Tab: shell ghi `super-key-mode` = 1 khi cần, có hoàn tác. Không chạm
  handler bên trong Alt-Tab.
- Xung đột trong key của module khác trong suite được gỡ, có hoàn tác.
- Phím chụp vùng mặc định là `<Shift><Super>s`. Phím này hiện không trùng gì
  trên máy (đã quét các schema ở mục 5.3).
- Super khi overview đang mở thì đóng overview. Không chuyển sang trang khác.

## 7. Kiểm chứng và tiêu chí chấp nhận

**Gate trước khi build** (người dùng chọn ngày 2026-12-10):

- Chạy lại spike trên testbed với `ibus-daemon` thật, không dùng stub. Trong
  dconf cô lập của testbed, chỉ bật engine xkb có sẵn của IBus. KHÔNG ĐƯỢC chạy
  Ktelex: Ktelex tạo thiết bị uinput thật, và phiên thật thấy thiết bị đó.
- Một client GTK4 Wayland trên testbed gõ qua text-input, nên phím đi qua
  IBus rồi được forward lại.
- Kiểm tra bảo vệ, trước và sau lần chạy:
  - danh sách `/dev/input` không đổi;
  - không có tiến trình ktelex mới;
  - mtime của dconf thật không đổi;
  - phiên thật không bị khóa.
- Đạt khi:
  - Ctrl+Shift chuyển bộ gõ;
  - Ctrl+Shift+C không chuyển, và client nhận đủ chữ C;
  - Caps Lock chuyển bộ gõ.
- Nếu không đạt, dừng lại và báo người dùng trước khi viết plan.

**gjs trần** (`gjs -m tests/run.js`):

- `rules.js`, làm sạch `xkb-options`:
  - đủ 32 tùy chọn Caps và 13 tùy chọn Ctrl+Shift;
  - giữ `caps:internal_nocancel`;
  - `grp:caps_toggle` là `grp:` duy nhất.
- Test chống lệch phiên bản: đọc `/usr/share/X11/xkb` trên máy, tính lại 2
  danh sách, so với danh sách trong code. Nếu xkeyboard-config đổi, test đỏ.
- Chuẩn hóa accelerator: các cặp tương đương ở mục 5.3 cho cùng kết quả.
- Máy trạng thái Ctrl+Shift: đủ 11 tình huống của spike, thêm nút chuột và cuộn
  chuột xen giữa (phải hủy).
- Hoàn tác key danh sách:
  - giữ phần tử người dùng thêm trong lúc switch bật;
  - tắt Caps không làm hỏng phần của Ctrl+Shift.

**Harness prefs** (`GSETTINGS_BACKEND=memory`):

- trang dựng được, switch ghi đúng key;
- nút chọn phím ghi accelerator;
- trạng thái hiển thị đủ `active`, `problem`, `off` và trường hợp shell không
  chạy;
- 2 dòng Super cũ mờ khi tùy chọn Super bật.

**Testbed** (`shield.sh`, cô lập; kiểm tra mtime dconf thật trước và sau):

- 11 tình huống của spike, chạy trên subsystem thật bằng virtual keyboard;
- Ctrl+Shift chuyển được khi overview đang mở (spike chỉ thử ở chế độ bình
  thường);
- khóa rồi mở khóa 3 lần: không rò handler hoặc watch; lần enable lúc mở khóa
  không ghi setting nào khi không có xung đột;
- một client Wayland GTK4 trên testbed ghi lại phím nhận được. Client phải nhận
  đủ Ctrl+Shift+C. Phải không có phím Shift bị mất;
- ghi một tùy chọn xung đột vào `xkb-options` khi switch đang bật → bị gỡ lại;
- Super: mở app grid, bấm lần nữa thì đóng;
- phím chụp vùng mở khung chụp, Selection được chọn;
- round trip: `dconf dump /` trước khi bật = sau khi tắt (cách đo giống
  Optimize Task 7);
- disable: không còn keybinding, handler hay watch (cách kiểm tra rò rỉ giống
  các tính năng trước);
- lúc idle: không timer nào chạy.

**Máy thật, sau khi đăng nhập lại** (người dùng kiểm tra):

- Ctrl+Shift và Caps Lock chuyển KtelexUs ↔ KTelex trong:
  - một app GTK (đi qua IBus forward);
  - IntelliJ (X11);
  - một app Qt;
- Ctrl+Shift+C trong terminal vẫn copy;
- Ctrl+Shift+C trong một app GTK khi đang ở KTelex: không chuyển bộ gõ
  (kiểm tra giới hạn engine IBus ở mục 5.5).

`./tools/check-all.sh` phải in `ALL CHECKS PASSED`.

**Kết quả testbed** (2026-12-10, Task 10):

- Cách chạy: `shield.sh` với `REALIBUS=1`, dconf cô lập chỉ có engine
  `xkb:us::eng` và `xkb:de::deu`, không có Ktelex. dconf ban đầu có sẵn xung
  đột: `xkb-options=['caps:escape', 'grp:ctrl_shift_toggle']`,
  `toggle-message-tray` có `<Shift><Super>s`, `overlay-key=''`.
- Lần 1 (`run-KB-verify`, commit d4230ef): mọi mục đạt, trừ round trip.
  `xkb-options` sau khi tắt là `['grp:ctrl_shift_toggle', 'caps:escape']`,
  bị đảo thứ tự. Nguyên nhân: Ctrl+Shift gỡ phần tử của nó trước, nên entry
  của Caps chỉ thấy danh sách đã thiếu phần tử đó. Khi Ctrl+Shift được trả
  trước, không còn phần tử nào làm mốc. Sửa ở commit f073a4b: entry danh sách
  ghi thêm thứ tự biết từ các entry cũ hơn trên cùng key (`prior.order`).
- Lần chạy cuối (commit f073a4b): 53 mục, xem bảng. Mục round trip in `FAIL`
  vì bộ so sánh tính cả key của GCM. Các dòng khác chỉ nằm trong
  `org/gnome/shell/extensions/gnome-customizer-manager`: 2 key switch do
  chính test ghi `false` rồi reset, và `keyboard-snapshot`.
- Lỗi của bộ test, không phải của tính năng: đường dẫn socket IBus của
  testbed dài 161 ký tự, bị cắt còn 108 byte thành `<repo>/.git/clau`. Socket
  cũ còn lại làm `ibus-daemon` lần sau lỗi `Address already in use`. Wrapper
  giờ xóa socket này trước và sau mỗi lần chạy.

| Mục | Kết quả |
|---|---|
| 11 tình huống spike (1A, 1C–1M) | đạt |
| Ctrl+Shift+C (tình huống 2) | client nhận 6/6 phím, không chuyển bộ gõ |
| Ctrl+Shift khi overview mở (1N) | chuyển 1 lần |
| Ghi lại xung đột khi switch bật (3a–3d) | bị gỡ lại; sau đó Ctrl+Shift chuyển đúng 1 lần |
| Super (4a, 4b) | mở app grid (state 2); bấm lần nữa thì đóng |
| Phím chụp vùng (5) | Selection false → true; đối chứng `open()` thường giữ false |
| Round trip | `dconf dump /` giống nhau, trừ key riêng `keyboard-snapshot` (`''` → `'{}'`), cùng cách đo với Optimize Task 7 |
| Khóa rồi mở khóa 3 lần | status và snapshot giống từng byte; dconf testbed không bị ghi; 2 handler `filter-keybinding` mỗi lần (không rò); Ctrl+Shift chạy sau mỗi lần mở khóa |
| Disable suite | không còn keybinding; watch đang chờ bị gỡ; handler 2 → 1, handler cũ đã ngắt; nhả Ctrl+Shift không chuyển; phím chụp vùng không chạy; Super về window picker |
| Enable lại | handler 1 → 2; Ctrl+Shift chuyển được |
| Idle 10 s | 0 callback của keyboard trong số 42507 callback ghi được |

- Kiểm tra bảo vệ: `/dev/input` 35 → 35, ktelex 1 → 1, phiên thật không bị
  khóa. Ở lần 1, mtime dconf thật đổi (1796916051 → 1796916718). Mtime mới
  trùng giây 22:31:58 với dòng `Enable ktelex` trong log Ktelex của phiên thật.
  Suy luận: người dùng chuyển bộ gõ trên phiên thật. Các lần chạy sau, mtime
  không đổi.
- Phát hiện nhỏ, để sau: sau khi gỡ lại xung đột, danh sách `changed` trong
  status lặp dòng (ví dụ `xkb-options −caps:escape` 2 lần).

## 8. Builder tự quyết

- Cấu trúc file bên trong `subsystems/keyboard/` và tên hàm.
- Tên và dạng dữ liệu của kind snapshot mới cho key danh sách. Ngữ nghĩa phải
  đúng như mục 5.4.
- Cách liệt kê các key keybinding của suite (mục 5.3).
- Câu chữ trên giao diện. Ý nghĩa phải giữ như mục 5.6.
