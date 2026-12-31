# Topbar & Panel — `alienware-topbar@hsx2coder`

Module duy nhất được phép chạm vào panel. Gộp từ `topbar-widgets`,
`topbar-panel-controls`, và phần panel của `gnome-customizer-manager` +
`system-monitor`.

## Schema

`org.gnome.shell.extensions.alienware-topbar` — 26 key.

| Nhóm | Key |
|---|---|
| Hình học | `panel-visible`, `panel-in-overview`, `panel-height`, `panel-position` *(enum top/bottom)*, `panel-corner-size`, `panel-button-padding`, `panel-indicator-padding`, `panel-icon-size` |
| Item panel | `background-menu`, `activities-button`, `show-apps-button`, `search-entry`, `start-search`, `max-search-results`, `notification-icon`, `keyboard-layout-indicator`, `accessibility-menu`, `power-icon`, `screen-sharing-indicator`, `screen-recording-indicator` |
| Accent | `accent-color-icon` |
| Clone | `clone-topbar`, `clone-show-clock`, `clone-show-tray` |

`panel-position` dùng GSettings enum thay cho `i` — đây là thay đổi cố ý: bản cũ
bind `int` vào `Adw.SwitchRow.active` nên warning mỗi lần mở prefs.

Clock & Calendar và Quick Settings là menu mặc định của GNOME, nên đã chuyển sang
`alienware-gnome-customizer-manager` (`subsystems/panel-menus/`). Giá trị cũ của
14 key được migration `migration-gcm-panel-menus-v2` chuyển sang, đọc qua bản
schema đóng băng trong `migrations/schemas-v2/`. System Monitor vẫn chiếm chỗ
đồng hồ, nhưng giờ qua cổng chung `lib/dateMenuVisibility.js` thay vì sửa
`clock-visible`.

Ghi chú migration: giá trị `clock-visible = false` do bản cũ tự ghi khi System
Monitor bật bị bỏ qua (không copy sang GCM), để đồng hồ không biến mất sau khi
nâng cấp. Các key đồng hồ GCM đã được v1 ghi (`clock-position`,
`clock-position-offset`) không bị reset bởi step v2 dù topbar không có giá trị.

## Cấu trúc

```
modules/alienware-topbar@hsx2coder/
├── extension.js                  entry: PanelHost → panel → clone → widgets
├── prefs.js                      5 trang + 2 trang của subsystem
├── schemas/
│   ├── …alienware-topbar.gschema.xml
│   ├── …clipboard-indicator.gschema.xml    (upstream port)
│   └── …commandmenu2.gschema.xml            (upstream port)
└── subsystems/
    ├── panel/host.js             PanelHost: cửa duy nhất vào panel
    ├── panel/api.js              PanelApi (70 method, tách từ GCM API.js)
    ├── panel/extension.js        bảng [key, apply, revert] cho mọi panel key
    ├── topbar-clone/main.js      clone bar lên màn hình phụ
    └── widgets/{clipboard,command-menu}/
```

## PanelHost

```js
PanelHost.enable(shellVersion) / disable()
PanelHost.addStatusItem(role, indicator, position, box)   // 'left'|'center'|'right'
PanelHost.addPanelBoxItem(role, actor, position, box)
PanelHost.getBox(side) / sideForIndex(index)
PanelHost.watch(cb)     // cb() khi engine lên/xuống
```

`addStatusItem` cố tình gọi `Main.panel.addToStatusArea` để override của
dash-to-panel trên panel object vẫn được giữ.

## Bảng key → hành vi

`subsystems/panel/extension.js` giữ một bảng duy nhất `[key, apply, revert]`.
`#assertEveryKeyHandled()` lúc enable sẽ so mọi key trong schema với bảng và
log lỗi nếu có key không handler — nên không thể thêm key mà quên implement.

Ngoại lệ duy nhất: `panel-corner-size`. API cũ không có method cho nó và
`topbar-panel-controls` gọi nhầm `panelButtonHpadding*` nên bán kính không bao
giờ đổi. Nay áp trực tiếp `border-radius` lên panel actor, nhớ style cũ để
revert đúng.

## Clone đa màn hình

`subsystems/topbar-clone/main.js`:

- `clone-topbar` được watch suốt vòng đời. Bản cũ `return` sớm và không có
  UI toggle, nên tắt là không mở lại được nếu không restart shell.
- Mỗi monitor không phải primary dựng một `ClonePanelBox` qua
  `Main.layoutManager.addChrome()` rồi `set_position(monitor.x, monitor.y)`.
- `monitors-changed` / `workareas-changed` chỉ connect một lần mỗi lần
  `enable()`, không connect lại mỗi lần toggle.
- Ba vùng: trái (workspace switcher), giữa (clock), phải (status area),
  điều khiển bằng `clone-show-clock` / `clone-show-tray`.

## Chuyển chế độ màn hình trong Quick Settings

**Gnome Customizer Manager → Quick Settings → Display Modes → Show Displays
in Quick Settings** ẩn/hiện ô **Displays** (mặc định bật). Quick Settings thuộc
Gnome Customizer Manager, không nằm trong Topbar & Indicators; module GCM phải
được bật. Multi-Monitor Clone ở Topbar chỉ điều khiển bản sao thanh top bar.

Bấm ô hoặc mũi tên để mở danh sách:

- **Mirror / Extend** chỉ áp dụng cho các màn đang bật, không tự bật mọi màn.
- Danh sách **toggle từng màn** có tên và connector (ví dụ `RTK 16″ · DP-1`),
  phản ánh output thực tế. Màn chính có nhãn **Primary**. Màn cuối đang bật
  không cho tắt, có chú thích **Keep one display enabled**.
- Chỉ còn một màn bật: nhãn **Single Display**, Mirror/Extend tạm khóa nhưng
  vẫn bật lại được những màn khác qua toggle. Không còn hai preset nhóm
  External Only / Built-in Only; dùng toggle để chọn chính xác từng màn.
- **Display Settings…**: mở trang Displays của GNOME để sắp xếp vị trí màn hình,
  chọn màn hình chính, độ phân giải, scale và các cấu hình chi tiết khác.

Đổi chế độ dùng `org.gnome.Mutter.DisplayConfig`, không còn nhờ
`switch_config()` của **Super+P** tự chọn primary/scale:

- Khi bật tile và mỗi lần GNOME báo `monitors-changed`, đọc/lưu bố cục Extend
  đầy đủ hiện tại: tọa độ x/y (trái/phải, trên/dưới, lệch mép), primary, scale,
  transform, mode ID (bao gồm refresh rate) và thuộc tính màu/underscan.
  Kéo sắp xếp trong GNOME Display Settings sẽ cập nhật profile; Mirror hoặc
  bố cục chỉ bật một phần màn hình không ghi đè bản Extend đầy đủ. Trước khi
  chuyển mode vẫn đọc lại trạng thái mới nhất để tránh dùng tọa độ cũ.
  Snapshot nằm trong key nội bộ `quick-settings-displays-extend-profile`, tồn
  tại qua relog; khởi động extension chỉ ghi nhận, không tự apply cấu hình.
- Quay lại Extend giữ nguyên tọa độ đã lưu nếu cùng bộ màn hình/connector và
  layout mode. Nếu mode ID hoặc scale không còn khả dụng, chọn lại thông số
  đang được hỗ trợ. Tắt màn nằm giữa có thể tạo khoảng trống không hợp lệ;
  planner giữ nguyên bố cục nếu còn liên thông, nếu không thì đưa các màn
  còn bật sát nhau theo khoảng dịch nhỏ nhất, không mặc định ép thành hàng
  ngang. Không sửa profile đầy đủ bằng bố cục subset tạm thời.
- Mirror ưu tiên primary thực tế, đặt màn đó đầu nhóm để Mutter giữ đúng
  physical primary, chọn độ phân giải chung và scale gần nhất. Ưu tiên timing
  không interlaced, fixed refresh gần **60 Hz** trên từng output thay vì giữ
  100/240 Hz bằng mọi giá. Chỉ dùng mode được từng màn quảng bá hỗ trợ;
  không tạo custom timing hay bỏ màn không tương thích. Mirror có một scale
  chung, không thể giữ scale độc lập như Extend.
- Toggle giữ primary nếu còn bật; tắt primary sẽ chọn một màn còn lại. Màn đã
  tắt không được ràng buộc mode/scale của nhóm đang dùng. Bật lại ưu tiên mode,
  scale, transform và vị trí trong profile hợp lệ; profile bộ màn khác không
  được áp dụng mù.
- Luôn đọc serial mới và gọi **VERIFY** trước khi apply **PERSISTENT**.
  GNOME hiện **Keep Changes / Revert Settings**; không xác nhận kịp thì Mutter
  tự hoàn tác. Không retry cấu hình stale và không fallback sang Super+P nếu
  phần cứng từ chối. Sau apply đọc lại nhóm output, mode, primary, scale và
  tọa độ. Thiếu output hoặc sai cấu hình sẽ yêu cầu **đúng dialog native của
  giao dịch đó** hoàn tác; không chạm vào confirmation của giao dịch mới hơn.
  Output active không chứng minh panel có hình: nếu đen màn do driver/cáp,
  không bấm Keep, GNOME tự rollback khi hết hạn.

Hotplug có một lần chờ 500 ms có thể hủy để Mutter xử lý trước, không polling.
Rút hết màn ngoài mà không còn output active: nếu panel có mode khả dụng,
phiên đang mở khóa, `PowerSaveMode = 0` và UPower báo nắp mở, VERIFY rồi bật
panel bằng **TEMPORARY** (không bắt bấm dialog trên màn đã rút, không ghi đè
chính sách dock lâu dài). Thiếu dữ liệu lid/power thì không cưỡng ép bật.
Không retry vô hạn với cùng serial/topology; lỗi được thông báo. Cắm lại màn
ngoài không tự tắt panel. Listener an toàn còn hoạt động khi chỉ ẩn tile; tắt
module GCM/extension thì gỡ toàn bộ signal/timer và trả quyền cho Mutter.

Các lựa chọn tạm khóa khi có request đang chạy để tránh bấm chồng. Hotplug
đổi danh sách connector hủy request cũ; callback tile cũ không được apply sau
khi tile mới đã tạo. Ẩn tile/disable hủy request, và giao dịch đã gửi nhưng
chưa hậu kiểm xong sẽ bị từ chối confirmation của chính nó khi có thể.
**Display Settings…** luôn truy cập được. Nhãn và switch lấy từ topology thực:

- Nhiều logical monitor, mỗi logical có một màn hình: **Extend**, kể cả sắp
  xếp dọc hoặc không thẳng hàng.
- Một logical monitor chứa nhiều màn hình vật lý: **Mirror**.
- Một output active: **Single Display**; bật/tắt từng output độc lập với chế độ.

Nhãn tile và menu phản ánh trạng thái thực, có tick xanh cho Mirror/Extend.
**Custom Layout** dành cho topology hỗn hợp (vừa mirror vừa extend), không dựa
vào lần bấm cuối để báo chế độ chưa áp dụng.

Runtime và key `quick-settings-displays` nằm trong module GCM tại
`subsystems/displays/{controller,controls,indicator,layout,switcher,transport,confirmation,prefs}.js`.
Khi disable, controller gỡ signal, hủy request đang chờ và hủy cả tile lẫn
submenu đã được Quick Settings reparent, không tự apply cấu hình khác.

Unit tests (monitor manager và UI dùng in-process fakes, không đổi màn hình thật):

```bash
gjs -m tests/run.js -- tests/test-display-modes.js tests/test-display-tile.js tests/test-display-settings.js tests/test-display-layout.js tests/test-display-switcher.js tests/test-display-transport.js tests/test-display-controls.js tests/test-display-transaction.js tests/test-display-confirmation.js
```

## Giữ Wired (LAN) luôn hiện trong Quick Settings

**Gnome Customizer Manager → Quick Settings → Toggles inside the menu → Always
show Wired (LAN)** điều khiển key `quick-settings-wired-always-show` (mặc định
`tắt`, giữ hành vi GNOME).

- Bật: giữ ô Wired gốc hiện cả khi chưa cắm dây. Khi không có connection item,
  ô hiện **Disconnected**, **Networking Disabled** hoặc **Unavailable** theo
  trạng thái client; bấm mở menu có sẵn để truy cập **Wired Settings**.
- Tắt: khôi phục ngay `_sync()` / `activate()` gốc và để GNOME tính lại việc
  hiện/ẩn theo trạng thái mạng hiện tại.
- Không tạo connection, không bật/tắt networking, không thay carrier và không
  ép icon LAN trên thanh panel hiện như thể đã kết nối.
- Module disable/lock gỡ hook và callback đang chờ network indicator tạo xong;
  unlock áp lại theo công tắc. Không polling hoặc tạo thêm NM client.

Implementation: GCM `subsystems/panel-menus/wired-visibility.js`, gọi từ
`quick-settings.js`. Unit tests với tile/settings/NetworkManager giả lập:

```bash
gjs -m tests/run.js -- tests/test-wired-visibility.js tests/test-wired-quick-settings.js
```

## Widgets

`clipboard` và `command-menu` là `Extension` thật, cần `settings-schema` riêng
nên được khởi tạo với metadata con trỏ `dir` về module này. Khi `PanelHost`
enable/disable, cả hai được dựng lại qua `PanelHost.watch()`.
