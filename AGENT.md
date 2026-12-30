# AGENT.md — Alienware Suite GNOME Shell Extension

> Hướng dẫn cho AI Agent về cấu trúc, quy tắc và cách đọc tài liệu của dự án này.
> Mọi file trong `docs/` là tài liệu nghiệp vụ chi tiết của từng module.

---

## 1. Tổng quan kiến trúc

Suite (container) load/unload các **module theo chức năng**. Mỗi module = một
chức năng, một schema, một trang prefs, một `enable-*` key.

```
alienware-hsx2coder-gnome@hsx2coder.github.com/
├── extension.js          ← AlienwareSuiteExtension: stylesheets, migrations, load/unload
├── prefs.js              ← AlienwareSuitePreferences: mở prefs theo module
├── modules.js            ← MODULES[] (thứ tự có ý nghĩa) + buildSubMetadata()
├── migrations.js         ← chuyển dconf một lần sang schema mới
├── lib/
│   ├── shieldFx.js            ← fade khoá / mở khoá, hoãn teardown (mục 2.1)
│   └── workspacesBoxLayout.js  ← patch _computeWorkspacesBoxForState dùng chung
├── migrations/schemas/   ← schema "đông lạnh" chỉ để migrations.js đọc
├── schemas/              ← suite schema: 9 enable-* + migration flag
├── suite.css             ← aggregated, do _loadStylesheets() nạp (KHÔNG đặt tên
│                           stylesheet.css: GNOME sẽ tự nạp thêm lần nữa → 2 lần restyle)
├── tools/                ← 15 static checks, xem mục 7
└── modules/              ← 5 module
```

### 1.1 Module và domain

| Module (uuid) | Chức năng | Schema id chính |
|---|---|---|
| `alienware-dash-to-panel@hsx2coder` | panel surgery core (clone panel, 3 box, statusArea) | `…extensions.dash-to-panel` |
| `alienware-topbar@hsx2coder` | **top bar & panel**: layout, clock, quick settings, panel items, multi-monitor clone, clipboard + command menu widgets | `…extensions.alienware-topbar` |
| `alienware-system-monitor@hsx2coder` *(thư mục: `alienware-monitor`)* | đồ thị hệ thống trong panel | `…extensions.system-monitor-next-applet` — **chưa có trong `modules/` (không nằm trong `modules.js`)** |
| `alienware-indicators@hsx2coder` | tray icons, capsnum, touchpad | `…extensions.indicators-appindicator`, `…capsnum-touchpad` — **chưa có trong `modules/` (không nằm trong `modules.js`)** |
| `alienware-gnome-customizer-manager@hsx2coder` | theme, lock screen, workspace, overview, OSD, window preview | `…extensions.gnome-customizer-manager` |
| `alienware-advanced-media-controller@hsx2coder` | MPRIS now-playing | `…extensions.advanced-media-controller` — **chưa có trong `modules/` (không nằm trong `modules.js`)** |
| `alienware-advanced-alt-tab@hsx2coder` | Window Application Manager: window switcher, hiệu ứng cửa sổ (Windows FX, `src/windowFx/`), resize cửa sổ (Window Sizing, `src/windowSizing/`), cài đặt hộp thoại file riêng (Custom Picker, `src/customPicker/`; picker ở `lib/filePicker/` + `tools/portal-picker/`) | `…extensions.advanced-alt-tab-window-switcher`, `…windows-fx`, `…window-sizing`, `…custom-picker` |
| `alienware-notification-configurator@hsx2coder` | MessageTray + notification daemon | `…extensions.notification-configurator` — **chưa có trong `modules/` (không nằm trong `modules.js`)** |
| `alienware-desktop-enable-gnome@hsx2coder` | desktop icon grid | `…extensions.ding` |

### 1.2 Bốn luật bất di bất dịch

1. **Chỉ `alienware-topbar` được ghi vào panel.** `Main.panel`, `_leftBox`,
   `_centerBox`, `_rightBox`, `statusArea`, `panelBox`. Module khác dùng
   `PanelHost` (`modules/alienware-topbar@hsx2coder/subsystems/panel/host.js`).
   Đọc thì được phép (ví dụ `Main.panel.statusArea.dateMenu._messageList`).
   `tools/check-wiring.py` chặn viết.
2. **Không tên GSettings key nào nằm ở 2 schema id** trừ khi được khai trong
   `tools/schema-collision-allow.txt` (chỉ in-house vs upstream port).
3. **Không ai gọi `lookupByUUID` trong suite.** Chạm panel qua `PanelHost`,
   chạm tweak API qua import trực tiếp.
4. **Mỗi module tự sở hữu file CSS của nó** (`stylesheet.css`); suite tự dò và
   nạp, không có cờ `hasStylesheet` nữa.

### 1.3 Thứ tự enable trong `modules.js`

```
dashToPanel → topbar → advancedMediaController → systemMonitor → indicators
→ gnomeCustomizerManager → notificationConfigurator → advancedAltTab → desktopIcons
```

- `dashToPanel` trước `topbar`: dash thay thế 3 box của panel, topbar phải nắm
  cấu trúc sau khi thay.
- `topbar` trước mọi consumer: mọi thứ lấy `PanelHost` từ đây.

### 1.4 API theo domain

`lib/API.js` cũ (Just Perfection reimplementation, 149 method) đã **tách theo
domain**, thân hành động giữ nguyên từng dòng:

| Class | Nơi ở | Chủ sở hữu |
|---|---|---|
| `PanelApi` | `alienware-topbar/subsystems/panel/api.js` | top bar & panel |
| `DashApi` | `alienware-dash-to-panel/lib/api.js` | dash |
| `AltTabApi` | `alienware-advanced-alt-tab/lib/api.js` | alt-tab |
| `API` | `alienware-gnome-customizer-manager/lib/API.js` | theme/workspace/overview/OSD |

Mỗi class có `open()`/`close()` riêng để hoàn tác đúng patch của nó.

**Bẫy khi tách:** thân method được copy nguyên văn nhưng có thể gọi **helper dùng
chung**. Helper đó phải tồn tại trong *từng* class, không chỉ một class. Tìm
"dead method" bằng cách so caller **trong file khác** sẽ xoá nhầm chính vì
caller nằm ở class anh em. Đã xảy ra 8 lần, tất cả bị `try/catch` nuốt nên chỉ
thấy stack trace. Chạy `check-engine-calls.py` sau **mọi** lần sửa engine.

### 1.5 Patch dùng chung

`_computeWorkspacesBoxForState` bị hai domain sửa (search entry của topbar,
app-grid height của customizer). `lib/workspacesBoxLayout.js` sở hữu patch,
refcount theo record, nên module nào tắt trước cũng không rò wrapper của
module kia. **Không được tự patch lại hàm này ở nơi khác.**

---

## 2. Vòng đời module

```
suite.enable()
  ├─ _loadStylesheets()          nạp suite.css + mọi modules/*/stylesheet.css,
  │                              chạy trong withChromeUnmapped() để không restyle cả shell
  ├─ getSettings(SUITE_SCHEMA)
  ├─ runMigrations()             1 lần, trước khi module đọc schema
  └─ for def of MODULES: if suite[def.enableKey] → _enableModule(def)
        new CLASS(buildSubMetadata(this, def)) → .enable()
```

`buildSubMetadata()` chỉ gắn `dir`/`path`/`uuid` của thư mục module vào
metadata gốc. `settings-schema` lấy từ `metadata.json` của chính module đó, và
`Extension.getSettings(id)` tự tìm `<dir>/schemas`.

### 2.1 Lock / unlock (`lib/shieldFx.js`)

Suite **không** có `unlock-dialog` trong `session-modes` (cố ý, đừng thêm), nên
GNOME gọi `disable()` khi khoá và `enable()` khi mở khoá. `lib/shieldFx.js`
hook `ScreenShield.prototype` (`activate`, `_resetLockScreen`,
`_continueDeactivate`, `_completeDeactivate`, `_activateFade`) để hai lần
chuyển này không giật:

```
khoá:  activate(animate) → pushMode → suite.disable()
         └─ LockChromeFade: giữ module sống, ẩn chrome phía trên shield,
            chặn keybinding ActionMode.ALL; teardown thật chạy khi
            'active-changed' (màn đã đen) hoặc sau 1600 ms
       _resetLockScreen: dialog warm-up ở opacity 1 qua 2 frame (paint đầu
         tốn ~150-220 ms) rồi fade 0→255 trong 320 ms; window_group giữ hiện
         dưới fade nên không có khoảng đen
mở:    _continueDeactivate → UnlockFade: shield được nâng lên trên cùng,
         dialog phủ màn trong lúc suite.enable() dựng lại module
         (beginSuiteBuild/endSuiteBuild), đợi frame ổn định rồi fade dialog
         255→0 trong 350 ms → _completeDeactivate
       mở khoá nhanh (còn đang fade khoá): LockChromeFade.revive(), không
         dựng lại gì
```

- `_activateFade(shortLightbox)` bị bỏ qua khi đang/đã mở khoá: timer 300 ms
  của `_lockScreenShown()` không bị huỷ và từng làm đen màn desktop.
- Không gọi `Main.layoutManager._updateVisibility()` lúc đang khoá; chỉ khôi
  phục `global.window_group.visible`.
- Module phải chịu được việc sống tiếp qua một chu kỳ khoá ngắn (revive) và
  nhận `sessionMode 'updated'` trong lúc vẫn đang chạy. Toggle `enable-*` bị
  tắt trong lúc khoá được áp ngay sau `revive()`.
- `isLockAnimating()` kéo dài tới idle `PRIORITY_HIGH` sau `activate()`: GNOME
  disable extension trong vòng `await`, chỉ extension đầu tiên chạy đồng bộ
  trong `pushMode`. `disable()` còn kiểm tra `_isLockedState()`.
- `LockChromeFade.teardownNow()` trả mode keybinding **trước** `_teardown()`:
  dash-to-panel `removeKeybinding()` bỏ qua binding có mode falsy (NONE), nên
  trả sau sẽ để lại binding Meta mồ côi và lần enable sau không add lại.
- **Failsafe:** GNOME gọi các hook ScreenShield trực tiếp, không bọc try/catch
  như `enable()`/`disable()`. Vì vậy phần của suite trong mỗi hook đều bọc
  lỗi và có hạn chót: khoá thì `LOCK_DEADLINE` → `showLockScreenNow()`, mở
  thì `UNLOCK_DEADLINE` / guard → `UnlockFade.finish()` → `_completeDeactivate`.
  Code gốc của GNOME (`orig.*`) luôn được gọi. Khi watchdog phải ra tay, journal
  có dòng `[alienware-suite] … directly`. Sửa hook thì giữ nguyên các bảo đảm
  này và chạy lại test lỗi cưỡng bức (ném exception, chặn ease opacity).
- `STATE.lockGen` tăng mỗi lần khoá/mở; callback frame/guard của lần khoá cũ
  tự thoát. Hook tự gỡ ở `_completeDeactivate` nếu suite không còn enable
  (`setSuiteActive`). `STATE` nằm trên `globalThis`, nên reload file khi đang
  khoá sẽ gỡ hook cũ rồi hook lại.

---

## 3. Viết module mới

1. `modules/alienware-<tên>@hsx2coder/` với `metadata.json`, `extension.js`,
   `prefs.js` (`prefsEntry` có thể bỏ nếu không có UI).
2. Thêm schema vào `modules/alienware-<tên>@hsx2coder/schemas/`, rồi
   `glib-compile-schemas --strict` (CI kiểm tra `gschemas.compiled` có mới hơn
   xml không).
3. Thêm `enable-<tên>` vào `schemas/…alienware-suite.gschema.xml`.
4. Thêm entry vào `MODULES` trong `modules.js` — đúng thứ tự mục 1.3.
5. Import + `CLASS_REGISTRY` ở `extension.js`, import + `PREFS_REGISTRY` ở
   `prefs.js`.
6. Nếu cần đọc/ghi panel: `import {PanelHost} from
   '../alienware-topbar@hsx2coder/subsystems/panel/host.js'` (số `../` tuỳ
   độ sâu, `./tools/check-wiring.py` bắt lỗi import không resolve).
7. `./tools/check-all.sh` phải xanh.

---

## 4. Di chuyển key giữa các schema

GNOME 45 bỏ cơ chế migration per-extension, nên:

1. Thêm `[fromId, fromKey, toId, toKey, asEnum?]` vào `KEY_MOVES` trong
   `migrations.js`.
2. Nếu schema cũ **không còn được ship**, copy nó (chỉ phần key liên quan) vào
   `migrations/schemas/` và `glib-compile-schemas --strict` thư mục đó —
   không có schema cũ thì migration sẽ âm thầm bỏ qua key.
3. Nếu giá trị cũ là `int` còn giá trị mới là `enum`: thêm `asEnum = true` và
   liệt kê nick trong `ENUM_NICKS`.
4. `gjs -m tools/migration-dry-run.js` để chứng minh map không gãy.
5. Xoá key cũ khỏi schema cũ. `check-dead-keys.sh` sẽ báo nếu còn key không
   ai đọc.

---

## 5. Quy ước code

- Không comment giải thích *cái gì*, chỉ giải thích *vì sao*.
- Comment phải ghi lại lý do tồn tại khi một cách làm trông thừa (ví dụ
  `#corner()` giải thích vì sao không dùng `panelButtonHpadding*` như bản
  cũ).
- Method `#private` của JS dùng khi thật sự cần; nếu một helper phải nằm ở
  hai class thì đó là dấu hiệu nên lên `lib/`.
- Không thêm abstraction cho một implementation. Không thêm config cho giá trị
  không đổi.

### 5.1 Hiệu năng khi idle

- Timer lặp phải bỏ qua công việc khi không ai thấy kết quả: menu đóng, màn
  hình tắt (`PowerSaveMode`, `screenShield.active`, 0 monitor) hoặc màn hình
  khóa (`isLocked`/`locked`/`isLockAnimating()`). Riêng widget trên panel chính
  (như graph `system-monitor` trong `restart_update_timer`) **không** được
  chặn bằng `!actor.is_mapped()`, chỉ chặn bằng `!actor.visible` khi menu
  đóng: khi chơi game fullscreen GNOME Shell ẩn `panelBox` làm actor bị unmap,
  nên `is_mapped()` sẽ đóng băng cả `CloneTopBar` ở màn phụ lẫn lịch sử đồ thị
  trong lúc chơi game. Ví dụ khác: poll Position MPRIS (`shouldPollPosition`),
  tần số CPU chỉ đọc khi menu mở (24 lần đọc sysfs async mỗi tick).
- Không gọi `set_style`/`set_width`/`text` với giá trị không đổi: các lệnh này
  vẫn tính lại CSS hoặc xếp lại layout.
- Chuỗi đọc async (mỗi core một file) phải có cờ in-flight và try/catch, để
  một lần đọc lỗi không dừng chuỗi mãi mãi và chuỗi không chồng lên nhau.
- Object của GNOME không có `destroy()` (ví dụ `MprisSource`) thì dùng chung
  một instance ở cấp module. Tạo mới mỗi lần build sẽ để lại subscription
  D-Bus sống mãi.
- Monkey-patch prototype phải idempotent (không bọc hai lần) và luôn được khôi
  phục trong `close()`/`disable()`, kể cả nhánh return sớm.

### 5.2 Rò rỉ bộ nhớ qua mỗi lần enable/disable

Mỗi lần khóa/mở khóa, các module bị disable rồi enable lại. Một object bị giữ
lại sau một lần disable sẽ thành một bản rò rỉ cho mỗi lần khóa.

- **Override `vfunc_*`**: GJS giữ mọi function đã hook làm vfunc cho đến khi
  shell tắt, kể cả sau `InjectionManager.clear()`. Vì vậy factory override
  không được tạo closure bắt `this` bên trong `enable()`. Quy tắc:
  - function override khai báo ở cấp module;
  - cache theo function gốc trong một `WeakMap`, để chỉ tạo một lần;
  - đọc instance hiện tại qua một biến module, gán trong `enable()`;
  - xóa biến đó trong `disable()` sau `clear()`;
  - khi biến là `null`, gọi thẳng hàm gốc.

  Ví dụ: `panelManager.js` (`boxPointerPreferredHeight`,
  `workspaceDotPreferredWidth`), `panel.js` (`mainPanelAllocate`),
  `overview.js` (`overviewControlsAllocate`). Method thường (không phải
  `vfunc_*`) không bị giới hạn này.
- **Menu của indicator trên panel**: `panel.js _onMenuSet` của GNOME gọi
  `menu.connectObject(..., panel)`. `PopupMenu` không phải là kiểu được
  signalTracker tự gỡ khi destroy, nên panel giữ menu và indicator mãi.
  `subsystems/panel/host.js` (`_installMenuUntrack`) gỡ kết nối này khi
  indicator bị destroy hoặc đổi menu. Đừng bỏ hook này.
- **Actor bị `remove_child` ra khỏi menu/box** không bị destroy cùng parent.
  Nếu một actor con của nó có handler bind tới widget, cả widget bị giữ lại.
  Widget phải tự destroy các actor có thể đang tách rời trong `destroy()` của
  nó. Ví dụ: clipboard `ClipboardIndicator.destroy()` (ô search, separator,
  nút Clear, empty-state).
- Kiểm tra: dump heap (`imports.system.dumpHeap`) ở cycle 3 và cycle N rồi so
  sánh số node theo loại. Số node của extension phải giữ nguyên.

---

## 6. Tài liệu

| File | Nội dung |
|---|---|
| `docs/topbar.md` | top bar & panel: layout, clock, quick settings, clone |
| `docs/ARCHITECTURE.md` | luồng enable/disable, ownership của panel |
| `docs/<module>.md` | nghiệp vụ chi tiết từng module |
| `CHECKPOINT.md` | trạng thái công việc hiện tại |
| `WORKLIST.md` | kế hoạch consolidation đã thực hiện + phát hiện |

---

## 7. Kiểm tra

Lỗi đã xảy ra trên máy thật: `tools/diag/suite-report.py [--since "-7 days"] [--full]`
gom lỗi của suite trong journal theo module, crash của gnome-shell, thời gian
login/unlock, và số đo mỗi phút của `lib/metrics.js` (RSS, CPU, fd, actor) ở
`~/.local/state/hsx2-suite/metrics.csv`.

```bash
./tools/check-all.sh
```

| Check | Bắt được gì |
|---|---|
| `check-syntax.sh` | JS không parse **dưới ngữ pháp ES module** (copy sang `.mjs` rồi `node --check`; `node --check foo.js` parse như script và bỏ sót lỗi) |
| `check-engine-calls.py` | `this.x()` trong 4 class engine không resolve; và consumer gọi method engine không có |
| `check-schema-collisions.sh` | key trùng tên giữa 2 schema id |
| `check-dead-keys.sh` | key khai báo mà không ai đọc; schema stale |
| `check-key-usage.py` | code đọc key mà không schema nào khai báo |
| `check-prefs-keys.py` | prefs bind key của **schema khác** (ràng hơn `check-key-usage`) |
| `check-unused-imports.py` | import còn lại sau khi di chuyển code |
| `check-imports.py` | named import không tồn tại ở module đích — **link-time error**, module fail lúc load |
| `check-shell-api.py` | `St`/`Clutter`/`Meta`/`Shell` class + method không tồn tại trong typelib đang cài (decompile `St-18.typelib` rồi so) |
| `check-wiring.py` | registry lệch, import gãy, viết panel ngoài PanelHost |
| `check-schemas.js` | mọi schema load và round-trip được |
| `migration-dry-run.js` | map migration không gãy |
| `check-migration-map.py` | bảng `KEY_MOVES` phải khớp schema thật: key đích tồn tại, mọi key legacy được phủ, nickname enum hợp lệ |
| `check-legacy-shell-api.py` | `imports.gi` / `global.log` / `lookupByUUID` trong code in-process; chỉ đường dẫn trong `tools/legacy-shell-api-allow.txt` được miễn |

Cả hai lỗi trên đều **không** bị syntax check thấy và đều làm module không
load được — `prefs.js` import một tên đã bị xoá, và `new St.CssProvider()` trong
khi St typelib của GNOME 50 không có class đó (GNOME sẽ disable cả extension).

Các allowlist có chủ đích, sửa khi thêm ngoại lệ mới:
`tools/schema-collision-allow.txt`, `tools/dead-keys-allow.txt`,
`tools/key-usage-allow.txt`.

`tools/check-lifecycle.py` và `tools/split-api.py` là công cụ báo cáo / lịch sử,
không nằm trong `check-all.sh`.
