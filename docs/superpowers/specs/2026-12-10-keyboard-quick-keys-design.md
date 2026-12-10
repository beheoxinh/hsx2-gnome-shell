# Keyboard Shortcut: phím nhanh (Super+V, Ctrl+Shift+Esc, luôn nằm trên)

Ngày: 2026-12-10. Bản này bổ sung cho
`docs/superpowers/specs/2026-12-10-keyboard-shortcut-design.md` (dưới đây gọi
là **spec gốc**). Mọi quy tắc của spec gốc vẫn áp dụng: ledger và undo (§5.4),
G1–G3, failsafe (§5.7), AGENT.md §5.1 (idle zero cost) và §5.2 (no leaks).

## 1. Mục đích

Người dùng muốn thêm 3 phím nhanh kiểu Windows vào trang Keyboard Shortcut:

- Super+V mở lịch sử clipboard;
- Ctrl+Shift+Esc mở trình quản lý tác vụ;
- một phím bật/tắt "luôn nằm trên" cho cửa sổ đang focus.

Cách chạy giống các tùy chọn hiện có: bật switch là phím chạy, tính năng tự gỡ
phím trùng, tắt switch thì trả lại đúng phần đã sửa.

## 2. Người dùng đã quyết (2026-12-10)

| Câu hỏi | Lựa chọn |
|---|---|
| Phím nào | Super+V → clipboard; Ctrl+Shift+Esc → task manager; cửa sổ luôn nằm trên. Không làm Super+E, Super+D, mic-mute, move-to-center |
| Kiểu dòng | `[phím][switch]` giống "Area screenshot key": đổi được phím |
| Ctrl+Shift+Esc mở app nào | Mission Center; nếu không có thì GNOME System Monitor |
| Phím mặc định cho luôn nằm trên | Shift+Super+T |
| Nhánh | Merge keyboard-shortcut vào master ở local, rồi làm trên nhánh mới |

## 3. Các cách làm

| Cách | Mô tả | Đánh đổi | Kết quả |
|---|---|---|---|
| A. Dòng `[phím][switch]` | Super+V và luôn-nằm-trên ghi phím vào key có sẵn (`toggle-menu` của clipboard, `always-on-top` của wm). Topbar và mutter tự bind. Ctrl+Shift+Esc do shell bind, giống area screenshot. Dùng lại planner và ledger | Thêm 1 nút phím cho mỗi dòng | **Người dùng chọn** |
| B. Phím cố định | Chỉ có switch | Ít UI hơn, nhưng không đổi được phím | Không chọn |
| C. Custom shortcut GNOME cho task manager | Tạo một mục trong `custom-keybindings` | Chạy được cả khi suite tắt, nhưng cần kind undo mới cho việc tạo/xóa đường dẫn relocatable | Loại; người dùng chọn shell bind |

## 4. Thiết kế

### 4.1 Ba tùy chọn mới

| id | Switch (b, mặc định false) | Phím (as, mặc định) | Ai bind phím | Đích ghi |
|---|---|---|---|---|
| `clipboard` | `keyboard-clipboard-history` | `keyboard-clipboard-history-key` = `['<Super>v']` | Module topbar (clipboard) | `org.gnome.shell.extensions.clipboard-indicator` (thư mục `alienware-topbar@hsx2coder`) `toggle-menu`: thêm phím |
| `task-manager` | `keyboard-task-manager` | `keyboard-task-manager-key` = `['<Control><Shift>Escape']` | Shell, qua `Main.wm.addKeybinding` trên key GCM | Không có |
| `always-on-top` | `keyboard-always-on-top` | `keyboard-always-on-top-key` = `['<Shift><Super>t']` | mutter | `org.gnome.desktop.wm.keybindings` `always-on-top`: thêm phím |

Thứ tự `OPTIONS`: `ctrl-shift`, `caps`, `screenshot`, `super`, `clipboard`,
`task-manager`, `always-on-top`. "Tùy chọn phím" là 4 tùy chọn có phím:
`screenshot` và 3 tùy chọn mới.

### 4.2 Một lần chạy (pass) cho tùy chọn phím đang bật

1. Phím phải dùng được (`isUsableShortcut`, cùng luật với area screenshot).
   Nếu không dùng được, trạng thái là problem ("Choose a key" hoặc "The key
   needs Ctrl, Alt or Super") và tùy chọn không đổi gì.
2. Phím không được trùng phím của một tùy chọn phím **đang bật** đứng trước nó
   trong `OPTIONS`. Nếu trùng, trạng thái là problem `Same key as "<tên>"`,
   và tùy chọn được coi như đang tắt: không ghi gì, không bind gì, các thay đổi
   cũ của nó được trả lại.
3. Tùy chọn có đích: nếu danh sách đích chưa có phím (so sánh sau
   `normalizeAccel`), ghi `gsetting-list` với `add: [phím]`. Undo xóa đúng phần
   tử đó.
4. Gỡ trùng: mọi keybinding đã quét có phím đó, **trừ đích của chính tùy
   chọn**, được gỡ giống area screenshot (spec gốc §5.3). Undo đặt phần tử về
   chỗ cũ.
5. `task-manager`: phần runtime bind key GCM, giống area screenshot.

Ví dụ trên máy thật (FACT, đọc bằng `gsettings get`), khi bật Super+V:

- `org.gnome.shell.keybindings toggle-message-tray`: `['<Super>v','<Super>m']`
  thành `['<Super>m']`. Super+M vẫn mở thông báo.
- `clipboard-indicator toggle-menu`: `['<Control>F9']` thành
  `['<Control>F9','<Super>v']`. Ctrl+F9 vẫn mở clipboard.

### 4.3 Đổi phím khi đang bật

Pass sau khi đổi phím trả lại các mục undo không còn cần (của phím cũ), rồi áp
dụng phím mới. Area screenshot đang chạy theo cách này.

### 4.4 Problem trên dòng trạng thái

| Tùy chọn | Điều kiện | Chữ |
|---|---|---|
| `clipboard` | `org.gnome.shell.extensions.alienware-suite enable-topbar` = false | `Turn on Top Bar: the clipboard history is part of it` |
| `clipboard` | `clipboard-indicator enable-keybindings` = false | `Turn on keyboard shortcuts in Top Bar, Clipboard` |
| `task-manager` | Không có `io.missioncenter.MissionCenter.desktop` và không có `org.gnome.SystemMonitor.desktop` | `Install Mission Center or System Monitor` |

Hai problem của `clipboard` không chặn thay đổi. Tùy chọn vẫn ghi phím, nên phím
chạy ngay khi người dùng sửa điều kiện đó. Cách này giống `ctrl-shift` khi có ít
hơn 2 bộ gõ.

### 4.5 Phần runtime của task manager

`TaskManagerKey` chỉ chạy trong shell:

- `sync(on)` bind hoặc gỡ bind `keyboard-task-manager-key`, với
  `IGNORE_AUTOREPEAT` và `MODES` (NORMAL | OVERVIEW, giống area screenshot).
- `sync` trả về problem ở §4.4 khi không tìm thấy app nào.
- Khi bấm phím: tìm app đầu tiên có trong `TASK_MANAGER_APPS` bằng
  `Shell.AppSystem.lookup_app`, rồi gọi `app.activate()`. Nếu app đang chạy,
  GNOME chỉ focus cửa sổ của nó. Việc tìm app diễn ra lúc bấm phím, nên app
  cài sau vẫn được dùng.
- Khi phím đang bind, `TaskManagerApps` (`taskManagerApps.js`) nghe signal
  `installed-changed` của `Shell.AppSystem`. Nó chỉ yêu cầu một pass khi app
  task manager đầu tiên xuất hiện hoặc app cuối cùng bị gỡ. Nhờ vậy status
  theo việc cài hoặc gỡ app mà không cần đổi setting nào (bản sửa sau final
  review, c960bb9). Khi tắt tùy chọn, signal được ngắt.

### 4.6 Giao diện

Group "Screenshot" đổi tên thành "Shortcuts" và chứa 4 dòng phím:

```
┌ Shortcuts ──────────────────────────────────────────────────────┐
│ Area screenshot key                    [Shift+Super+S]  [ off ] │
│   Opens the screenshot tool with Selection chosen               │
│ Clipboard history                             [Super+V] [ on  ] │
│   Opens the clipboard history of the top bar                    │
│   ● Active · toggle-message-tray −<Super>v, toggle-menu +<Super>v│
│ Task manager                         [Shift+Ctrl+Escape] [ off ]│
│   Opens Mission Center, or System Monitor without it            │
│ Keep window on top                     [Shift+Super+T]  [ off ] │
│   Turns always on top on and off for the focused window         │
└─────────────────────────────────────────────────────────────────┘
```

- Mỗi dòng phím dùng chung dialog bắt phím hiện có.
- Dialog từ chối phím mà một tùy chọn phím khác đang giữ, dù tùy chọn đó bật
  hay tắt. Dialog đổi body thành `Already used by "<tên>"`.

### 4.7 Không làm

- Không sửa code module topbar. Phím của clipboard vẫn do topbar bind.
- Không làm Super+E, Super+D, mic-mute, move-to-center.
- Không tạo custom shortcut GNOME.
- Màn hình khóa: `metadata.json` có `session-modes: ["user"]`, nên GNOME tắt
  suite, gồm cả topbar, khi khóa. [Inference] Super+V không mở clipboard trên
  màn hình khóa. Testbed kiểm tra điều này (§5).

## 5. Kiểm thử

- Unit (bare gjs, `timeout 300 gjs -m tests/run.js`): rules, planner,
  settings, controller.
- Prefs harness (`.git/claude-wip/prefs-harness`, untracked giống Optimize):
  - 4 dòng phím có nút phím và switch;
  - nhãn phím đúng;
  - dialog từ chối phím trùng.
- Testbed (shield.sh, kiểm tra an toàn như spec gốc §7):
  1. Super+V mở menu clipboard, bấm lần nữa thì đóng.
  2. `toggle-message-tray` và `toggle-menu` có giá trị như §4.2.
  3. Đổi phím Super+V → Super+C: giá trị cũ về lại, phím mới được áp dụng.
  4. Hai tùy chọn cùng một phím: tùy chọn sau báo problem; ghi dconf không qua
     lại giữa các pass.
  5. Ctrl+Shift+Esc gọi activate cho Mission Center, với `ctrl-shift` cũng bật;
     bộ gõ không bị chuyển.
  6. Shift+Super+T là action `always-on-top` của mutter.
  7. Super+V trên màn hình khóa không mở gì.
  8. Round trip bật hết rồi tắt hết: mọi key ngoài các key GCM giống hệt ban
     đầu, so sánh như spec gốc §7.
  9. Lock/unlock ×3, disable, idle 10 s.
- Máy thật, sau khi đăng nhập lại:
  - Super+V mở clipboard;
  - Super+M mở thông báo;
  - Ctrl+Shift+Esc mở Mission Center;
  - Shift+Super+T ghim cửa sổ.

### Kết quả testbed (2026-12-11, code 61a1460)

Lần chạy `QK-verify`: `REALIBUS=1 PROF=1`, 3 chu kỳ lock/unlock, chỉ dùng
engine xkb có sẵn của IBus (us, de), không chạy Ktelex.

| Hạng mục | Kết quả |
|---|---|
| Case 1–9 | 56 PASS, 0 FAIL, 0 ERR |
| Log shell | WARN 0, JSERR 0 |
| Live session trước/sau | dconf mtime không đổi, `dconf dump /` không có diff, LockedHint=no, `/dev/input` 35, số Ktelex không đổi, không còn process testbed |

- Case 6: action `always-on-top` của mutter bật rồi tắt `is_above()`. Không
  cần chuyển sang `toggle-above`.
- Case 9a: idle 10 s với cả 7 tùy chọn bật, không có callback nào từ
  `subsystems/keyboard/` hoặc `lib/` chạy.
- Case 8: giá trị hiệu lực của mọi key ngoài GCM giống ban đầu. Riêng
  `xkb-options`: nếu ban đầu được đặt tường minh là `[]` (bằng default), sau
  round trip nó bị reset về default. Giá trị vẫn là `[]`, chỉ mất cờ user-set.
  Đây là hành vi có chủ đích của kind `gsetting-list` ("a list that ends up
  equal to its default is reset", `subsystems/optimize/actions.js`), có từ
  trước quick keys.
- Hai lỗi của test trong lần chạy đầu đã được sửa. Code không đổi.
  - dash-to-panel (`isolate-workspaces`) inject `Shell.App.prototype.activate`.
    Khi suite khởi động lại lúc lock/unlock, nó đặt lại bản gốc đã lưu và làm
    mất stub của test. Lần chạy chẩn đoán `QK-diag4` cho thấy `_press` vẫn chạy
    sau unlock. Sau khi sửa, stub chỉ tồn tại quanh mỗi lần bấm.
  - Lần chạy đầu so case 8 theo từng dòng dump. Sau khi sửa, case 8 so theo
    giá trị hiệu lực. Mọi dòng "reset về default cùng giá trị" vẫn được in ra.

### Kết quả testbed bản sửa final review (2026-12-11, code c960bb9)

Lần chạy `QK-fix`: 1 chu kỳ lock/unlock, IBus stub. "Gỡ" System Monitor nghĩa
là ghi một file `.desktop` có `Hidden=true` vào data dir riêng của testbed.
Không có thao tác nào đổi setting GCM giữa các bước F2, F3 và F6.

| Case | Kết quả |
|---|---|
| F1 bật khi không có app: problem "Install Mission Center or System Monitor" | PASS |
| F2 cài lại System Monitor: status thành active sau ~4,8 s, 1 lần ghi status | PASS |
| F3 gỡ app cuối cùng: status báo problem sau ~5,0 s | PASS |
| F4 cài một app không liên quan: không ghi status | PASS |
| F5 tùy chọn tắt: gỡ app không ghi status | PASS |
| F6 sau 1 chu kỳ lock/unlock: gỡ thì báo problem, cài thì active | PASS |
| Log shell | WARN 0, JSERR 0 |
| Live session trước/sau | dconf mtime không đổi, `dconf dump /` không có diff, LockedHint=no, `/dev/input` 35, số Ktelex không đổi |

[Inference] Độ trễ ~5 s đến từ lúc GNOME nhận ra thay đổi app (`lookup_app`
cũng chỉ đổi kết quả sau khoảng thời gian đó, PRE.1 đo 5,3 s). Không phải
do pass của suite.

## 6. Builder tự quyết (các lựa chọn của Claude, người dùng xem lại)

- Group "Screenshot" đổi tên thành "Shortcuts" để chứa 4 dòng phím.
- `opts` của planner đổi từ `{arm, screenshotKey}` thành
  `{arm, keys: {<id>: accel|null}}`, và `optsFrom(getStrv)` dựng `opts` cho cả
  shell lẫn prefs.
- Tên tùy chọn (`title`) chuyển vào `OPTIONS`. Prefs và chữ "Same key as" dùng
  chung tên đó.
- Shell đọc key suite `enable-topbar` qua backend hiện có, với `dir` là `..`
  (thư mục `schemas/` của suite nằm cạnh `modules/`).
- Phím trùng: tùy chọn đứng sau báo problem và được coi như đang tắt.
- Dòng trạng thái của task manager không ghi "Opens Mission Center". Lý do:
  kênh runtime chỉ trả về problem.
