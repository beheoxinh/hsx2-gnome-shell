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

- **Mirror**: cùng một desktop trên các màn hình (nhân bản nội dung, không phải
  chỉ clone thanh top bar).
- **Extend**: nối các màn hình thành vùng desktop mở rộng.
- **External Only** / **Built-in Only**: chỉ dùng màn hình ngoài / màn hình tích
  hợp; hai lựa chọn này chỉ có trên máy có màn hình tích hợp.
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
  layout mode. Nếu mode ID hoặc scale không còn khả dụng, chỉ chọn lại thông
  số đang được hỗ trợ, không bỏ tọa độ rồi tự xếp ngang. GNOME VERIFY vẫn kiểm
  tra hình học: nếu thông số mới gây chồng lấn hoặc khoảng trống không hợp lệ,
  báo lỗi và giữ cấu hình hiện tại thay vì âm thầm đổi cách sắp xếp.
- Mirror ưu tiên primary đã dùng trước đó, đặt màn đó đầu nhóm mirror để
  Mutter giữ đúng physical primary, chọn độ phân giải chung và scale gần nhất
  với scale của primary. Refresh rate được chọn riêng cho mỗi màn hình, ưu tiên
  giữ mode hiện tại khi tương thích. Mirror chỉ có **một scale chung** nên không
  thể giữ đồng thời scale riêng của từng màn như Extend.
- External/Built-in Only giữ vị trí tương đối giữa các màn còn bật, chỉ dịch
  chung gốc tọa độ về (0,0); không ép thành hàng ngang. Primary được giữ nếu
  màn đó vẫn thuộc nhóm được bật. Nếu bỏ màn nằm giữa khiến nhóm còn lại rời
  nhau, VERIFY có thể từ chối thay vì tự sửa bố cục. Nếu đổi bộ màn hình,
  snapshot cũ không được áp dụng mù; Extend dựng lại bố cục liên tiếp từ các
  mode hiện có (ưu tiên mode độc lập hiện tại hoặc preferred/native).
- Luôn đọc serial mới và gọi **VERIFY** trước khi apply **PERSISTENT**.
  GNOME hiện **Keep Changes / Revert Settings**; không xác nhận kịp thì Mutter
  tự hoàn tác. Không retry cấu hình stale và không fallback sang Super+P nếu
  phần cứng từ chối. Lỗi được thông báo, không đánh dấu chế độ chưa áp dụng.

Tile không tự đổi chế độ khi bật/tắt công tắc hiển thị, khóa/mở khóa hoặc disable
extension. Các lựa chọn tạm khóa khi có request đang chạy để tránh bấm chồng;
ẩn tile/disable hủy request chưa gửi, còn confirmation đã gửi vẫn do Mutter
quản lý rollback. Khi GNOME không cho chuyển (ví dụ chỉ có một màn hình), các
chế độ bị vô hiệu hóa nhưng **Display Settings…** vẫn truy cập được. Trạng thái
theo `monitors-changed`, không polling. Khi `get_switch_config()` trả `UNKNOWN`
(kể cả sau khi chọn Extend hoặc khôi phục cấu hình từ GNOME Settings), tile đọc
topology thực tế:

- Nhiều logical monitor, mỗi logical có một màn hình: **Extend**, kể cả sắp
  xếp dọc hoặc không thẳng hàng.
- Một logical monitor chứa nhiều màn hình vật lý: **Mirror**.
- Máy có panel tích hợp nhưng chỉ panel đang hoạt động: **Built-in Only**;
  chỉ các màn hình ngoài hoạt động: **External Only**.

Nhãn tile hiển thị chế độ nhận diện được, menu có dấu tick xanh ở đúng một
chế độ hiện tại. **Custom Layout** chỉ dành cho topology không khớp bốn chế
độ (ví dụ vừa mirror vừa extend), hoặc không đọc được topology; không dựa
vào lần bấm cuối để báo một chế độ chưa được áp dụng.

Runtime và key `quick-settings-displays` nằm trong module GCM tại
`subsystems/displays/{controller,indicator,layout,switcher,transport,prefs}.js`.
Khi disable, controller gỡ signal, hủy request đang chờ và hủy cả tile lẫn
submenu đã được Quick Settings reparent, không tự apply cấu hình khác.

Unit tests (monitor manager và UI dùng in-process fakes, không đổi màn hình thật):

```bash
gjs -m tests/run.js -- tests/test-display-modes.js tests/test-display-tile.js tests/test-display-settings.js tests/test-display-layout.js tests/test-display-switcher.js tests/test-display-transport.js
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
