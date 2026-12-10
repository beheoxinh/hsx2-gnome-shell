# Gnome Optimize: các tùy chỉnh làm GNOME nhẹ và mượt hơn

Ngày: 2026-12-10. Trạng thái: người dùng đã duyệt ngày 2026-12-10.

## 1. Mục đích

Người dùng muốn **Gnome Optimize** (trang trong prefs của GCM) là nơi bật/tắt
các tùy chỉnh và cấu hình giúp GNOME mượt và nhẹ hơn. Trang này không phải
công cụ đo hay debug.

Bản đang chạy chỉ có frame probe
(`docs/superpowers/specs/2026-12-10-frame-probe-design.md`), nên trang trông
như một màn hình debug. Lý do: audit sáng 2026-12-10 kết luận "đo trước rồi mới
chỉnh", nên phần đo được làm trước. Người dùng đã bác cách trình bày này. Từ
spec này trở đi:

- phần đầu và phần chính của trang là các tùy chỉnh;
- probe thu gọn thành một mục gập ở cuối trang, chỉ dùng để kiểm tra một tùy
  chỉnh có tác dụng thật hay không.

Spec này thay mục 5.6 (giao diện prefs) của spec probe về vị trí của probe
trên trang. Các phần khác của spec probe giữ nguyên.

## 2. Mục tiêu, ngoài phạm vi, phản mục tiêu

**Mục tiêu**

- G1. Mở trang là thấy các tùy chỉnh, chia theo nhóm. Mỗi tùy chỉnh là một
  dòng có switch. Switch bật nghĩa là tùy chỉnh đang có hiệu lực.
- G2. Mỗi dòng ghi rõ ba điều:
  - nó đổi gì (key, unit hoặc file cụ thể);
  - bằng chứng tác dụng, có nhãn "Đo trên máy này", "Đo trên testbed" hoặc
    "Chưa đo", kèm con số nếu có;
  - đánh đổi.
- G3. Nút **Áp dụng đề xuất** bật cùng lúc các mục được đánh dấu đề xuất (quy
  tắc ở mục 5.3). Trước khi áp dụng, một dialog liệt kê từng mục và đánh đổi
  của nó.
- G4. Nút **Khôi phục tất cả** trả mọi mục đã đổi về đúng giá trị trước đó.
  Tắt switch của một dòng làm việc tương tự cho riêng dòng đó.
- G5. Mọi thay đổi chỉ nằm trong user của người dùng và đảo ngược được. Giá
  trị cũ được lưu **trước** lần ghi đầu tiên.
- G6. Switch phản ánh trạng thái thật. Nếu người dùng đổi cùng setting ở nơi
  khác (GNOME Settings, `gsettings`, trang khác của suite), dòng tự cập nhật.
- G7. Frame probe nằm trong một mục gập ở cuối trang, mặc định đóng.
- G8. Shell không tốn thêm gì: toàn bộ code mới chạy trong tiến trình prefs.
  Không có timer, handler hay code mới nào trong gnome-shell.

**Ngoài phạm vi (bản này)**

- Tầng hệ thống: kernel, sysctl, GPU driver, CPU power (EPP, governor, RAPL),
  quạt, Intel TCC, PPD. Các tầng này thuộc epp-watchdog và alienware-thermal.
- Panel "gợi ý hệ thống" chỉ đọc (lệnh để người dùng tự chạy) trong scope C ban
  đầu. Để lại cho bản sau (quyết định của người viết doc, mục 6).
- Tự áp dụng khi login, theo dõi nền, đo tự động.
- App riêng của người dùng: hsx2dock, devtools-app-client (WebKit env),
  ulauncher, các unit `update-*`.

**Phản mục tiêu**

- Tùy chỉnh placebo được trình bày như có tác dụng.
- Một thay đổi mà "Khôi phục" không trả về được trạng thái cũ.
- Chạm vào IBus hoặc `ibus-engine-ktelex` (bộ gõ tiếng Việt).
- Bất kỳ tùy chỉnh nào làm hỏng login, lock hoặc unlock.

## 3. Ràng buộc

- AGENT.md §5.1 (idle không tốn gì) và §5.2 (không rò rỉ qua enable/disable).
  G8 đáp ứng cả hai vì shell không có code mới.
- AGENT.md §1.2 luật 2: không thêm key trùng tên giữa các schema id.
- Prefs chạy trong tiến trình gjs `org.gnome.Shell.Extensions`. Mọi lệnh
  D-Bus và file I/O phải async, không chặn UI.
- Schema của module khác được mở bằng `Gio.SettingsSchemaSource.new_from_directory`
  trên thư mục `schemas` của module đó. Đây là mẫu đã có trong suite
  (`modules/alienware-topbar@hsx2coder/prefs.js:227`).
- Chuỗi giao diện bằng tiếng Anh, qua gettext, như phần còn lại của prefs.
- `./tools/check-all.sh` phải pass.

## 4. Các phương án đã cân nhắc

| Phương án | Ưu | Nhược | Kết quả |
|---|---|---|---|
| A. Toggle trong prefs ghi thẳng vào setting/unit/file, có snapshot để khôi phục | Shell không tốn gì; có hiệu lực ngay; một cơ chế cho cả 4 nhóm | Prefs phải tự lưu giá trị cũ | **Chọn** |
| B. Subsystem trong shell áp dụng override theo session (giống `animation` = Off) | Tắt suite là tự hết hiệu lực | Không với tới service, LocalSearch hay cursor; thêm code shell phải đúng §5.2 | Bỏ |
| C. Preset 3 mức (Mặc định / Cân bằng / Mượt tối đa) | Đơn giản | Không chỉnh được từng mục | Người dùng chọn A + nút đề xuất |

## 5. Thiết kế

### 5.1 Thành phần

Thư mục mới `modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/optimize/`:

| File | Vai trò |
|---|---|
| `catalog.js` | Bảng khai báo các tùy chỉnh (mục 5.2): id, nhóm, chữ hiển thị, bằng chứng, đánh đổi, `recommended`, danh sách action |
| `actions.js` | Bốn loại action (mục 5.4): đọc trạng thái, áp dụng, khôi phục. Backend (Gio.Settings, systemd D-Bus, file) được truyền vào để test bằng fake |
| `cursor.js` | Sinh bản tĩnh của một cursor theme (mục 5.5) |
| `prefs.js` | Trang Gnome Optimize: các nhóm toggle, hai nút, mục gập chứa probe |

`subsystems/frame-probe/prefs.js` export thêm một hàm dựng phần probe để đặt
vào mục gập. Hàm `buildFrameProbePage` hiện tại không còn được trang gọi.
Không có file mới phía shell.

### 5.2 Danh mục (bản đầu)

Số liệu "đo trên máy này" lấy từ audit live 2026-12-10
(`.git/claude-wip/reports/Rà soát GNOME đang chạy 2026-12-10 chiều.md`) và
lần đo probe của người dùng lúc 18:37. Số của service đọc lúc uptime 18,7 phút.

**Nhóm "Effects & overview"**

| id | Đổi gì | Đích | Bằng chứng | Đánh đổi | Đề xuất |
|---|---|---|---|---|---|
| `animation-faster` | GCM `animation` | 1 (GNOME default) → 4 (Faster) | Chưa đo. INFERENCE: hiệu ứng ngắn hơn thì ít khung có nguy cơ trễ hơn; khung nặng đầu tiên khi mở overview (70,5 ms) không nhẹ đi | Hiệu ứng ngắn hơn | Theo testbed (mục 7) |
| `no-app-grid-workspaces` | GCM `workspaces-in-app-grid` | true → false | Chưa đo. HYPOTHESIS: mở app grid phải vẽ ít thumbnail hơn | Mất hàng workspace phía trên app grid | Theo testbed |
| `overview-search-apps-only` | `org.gnome.desktop.search-providers disable-external` | false → true | Chưa đo. HYPOTHESIS: gõ tìm trong overview bớt truy vấn D-Bus tới app khác | Mất kết quả từ Files và các app khác | Không |

**Nhóm "Top bar"**

| id | Đổi gì | Đích | Bằng chứng | Đánh đổi | Đề xuất |
|---|---|---|---|---|---|
| `sysmon-slower` | `system-monitor-next-applet` `net-refresh-time`, `cpu-refresh-time` | 1000 → 2000 ms, 1500 → 3000 ms | Đo trên máy này, trước fix 472d240: mỗi lần cập nhật là một lần redraw top bar trên mọi panel, khoảng 3 relayout/s. Sau fix, relayout trên testbed còn 0; số redraw sau fix chưa đo | Số liệu cập nhật chậm gấp đôi | Theo testbed |
| `clone-bars-no-status` | topbar `clone-show-tray` | true → false | Đo trên máy này: redraw top bar trên HDMI gây 17 trong 22 lần eDP dispatch trễ hơn 2 ms (khi cắm màn ngoài) | Màn phụ mất tray và system monitor | Không |

**Nhóm "Pointer"**

| id | Đổi gì | Đích | Bằng chứng | Đánh đổi | Đề xuất |
|---|---|---|---|---|---|
| `still-busy-pointer` | `org.gnome.desktop.interface cursor-theme` + theme sinh ra | `hsx2-cursor` → `hsx2-cursor-static` | Đo trên máy này: `realize_cursor` 42 ms/s (62 lần/s trên 3 màn) khi con trỏ ở trạng thái "đang bận" | Con trỏ "đang bận" không quay | Có |

Chuyển sang Adwaita không giải quyết được: FACT, `progress` và `wait` của
Adwaita có 60 frame mỗi cái. `hsx2-cursor` có 13 file động (8–16 frame;
`loginspinner` 61 frame).

Đánh đổi chỉ là hình thức: frame đầu vẫn là hình "đang bận", nên người dùng
vẫn biết app đang bận; chỉ chuyển động mất đi.

**Nhóm "Background services"**

| id | Đổi gì | Đích | Bằng chứng | Đánh đổi | Đề xuất |
|---|---|---|---|---|---|
| ~~`index-not-on-battery`~~ | `org.freedesktop.Tracker3.Miner.Files index-on-battery` | true → false | [sau khi làm] **Bỏ khỏi danh mục.** FACT: schema đánh dấu key này deprecated, và `/usr/libexec/localsearch-3` không chứa chuỗi `index-on-battery`. Toggle sẽ đổi một key không ai đọc | — | — |
| `index-personal-folders` | `index-recursive-directories` | `['$HOME']` (mặc định của distro) → 6 thư mục XDG (`&DESKTOP`, `&DOCUMENTS`, `&DOWNLOAD`, `&MUSIC`, `&PICTURES`, `&VIDEOS`) | FACT: đang index cả các repo và `node_modules`; CPU đo được nhỏ | Files và overview tìm được ít file hơn | Không |
| `no-calendar-reminders` | autostart `org.gnome.Evolution-alarm-notify`; [sau khi làm] chặn bằng mask unit `evolution-alarm-notify.service` rồi stop | đang chạy → không chạy | Đo trên máy này: 37,4 MB, 0,7 s CPU trong 18,7 phút | Mất popup nhắc lịch | Không |
| `no-remote-desktop` | `org.gnome.desktop.remote-desktop.rdp enable`, `.vnc enable`, unit `gnome-remote-desktop.service` | đang bật → tắt | Đo trên máy này: 26,0 MB, 0,14 s CPU trong 18,7 phút | Không truy cập máy này từ xa được nữa (RDP và VNC hiện đang bật) | Không |

Với hai dòng service cuối, trang đọc RAM và CPU của unit qua D-Bus một lần mỗi
khi mở trang (`MemoryCurrent`, `CPUUsageNSec`) và hiện trong dòng, thay cho số
cố định trong bảng.

Dòng nào không áp dụng được trên máy thì hiện nhưng bị khóa, kèm lý do. Ví dụ:
cursor theme hiện tại không có hình động, schema không tồn tại, unit không có.

### 5.3 Quy tắc "đề xuất"

Một mục được đánh dấu đề xuất khi thỏa **cả hai** điều kiện:

1. Có tác dụng đo được (trên máy này hoặc trên testbed), **hoặc** không có
   đánh đổi nào người dùng nhìn thấy.
2. Đánh đổi chỉ là hình thức (nhìn, tốc độ cập nhật); không mất chức năng.

Mục mất chức năng (tìm kiếm, nhắc lịch, Remote Desktop, tray trên màn phụ)
không bao giờ là đề xuất; người dùng tự bật từng mục.

Ba mục ghi "Theo testbed" chỉ trở thành đề xuất nếu phép đo ở mục 7 cho thấy
có tác dụng. Nếu không có tác dụng, mục vẫn nằm trên trang với nhãn "Đo trên
testbed: không thấy khác biệt".

**"Có tác dụng"** nghĩa là cả hai điều sau đều đúng, với 3 lần đo cho mỗi
trạng thái (tắt và bật):

- trung vị của chỉ số giảm ít nhất 20%;
- khoảng giá trị (min–max) của hai trạng thái không chồng lên nhau.

Chỉ số cho từng mục:

- `animation-faster`, `no-app-grid-workspaces`: tổng ms trễ (`late.sumMs`)
  và số khung vượt ngân sách trong 10 lần mở overview hoặc app grid;
- `sysmon-slower`: số khung/s khi desktop đứng yên, chỉ có system monitor
  cập nhật (lúc đó mỗi khung là một lần redraw top bar).

Builder chạy phép đo này trong lúc làm, không chờ người dùng.

**[sau khi làm] Kết quả testbed (2026-12-10).** Shell headless có 3 màn ảo
240/60/100 Hz và bộ extension thật. Có 4 trạng thái, mỗi trạng thái 3 lần,
chạy xen kẽ. Trạng thái "base" (`animation` 1, `workspaces-in-app-grid` true,
net 1000 ms, cpu 1500 ms) là trạng thái tắt của cả ba mục. Mỗi lần đo có ba
lượt probe:

- mở và đóng overview 10 lần;
- mở và đóng app grid 10 lần;
- 12 s đứng yên, chỉ system monitor cập nhật.

Số trong bảng là trung vị, trong ngoặc là min–max. Script nằm ở
`.git/claude-wip/testbed/probe/opt-ab.js` và `tools/opt-sum.py`.

| Mục | Chỉ số | Tắt | Bật | Kết luận |
|---|---|---|---|---|
| `animation-faster` | overview `late.sumMs` | 133.5 (109.6–200.4) | 95.9 (91.4–96.1) | giảm 28%, không chồng |
| | overview số khung trễ | 23 (21–25) | 21 (21–22) | giảm 9%, chồng |
| | app grid `late.sumMs` | 143.2 (134.7–162.4) | 165.5 (140.9–170.7) | tăng 16%, chồng |
| | app grid số khung trễ | 34 (28–39) | 28 (27–29) | giảm 18%, chồng |
| | overview số frame vẽ | 2179 (2164–2179) | 1382 (1377–1401) | giảm 37%, hệ quả của hiệu ứng ngắn hơn, không phải chỉ số của quy tắc |
| `no-app-grid-workspaces` | app grid `late.sumMs` | 143.2 (134.7–162.4) | 129.9 (91.7–143.5) | giảm 9%, chồng |
| | app grid số khung trễ | 34 (28–39) | 40 (36–45) | tăng 18%, chồng |
| `sysmon-slower` | frame/s khi đứng yên (3 màn) | 6 (5.5–6.5) | 3.75 (3.75–4.25) | giảm 38%, không chồng |

Cách đọc quy tắc: mục 5.3 liệt kê hai chỉ số, nên cả hai phải đạt trên cùng
một thao tác.

Theo cách đọc đó:

- `sysmon-slower` có tác dụng, nên là đề xuất.
- `animation-faster` không có tác dụng. Overview vẽ 2179 → 1382 frame (ít hơn
  37%) và tổng ms trễ giảm, nhưng số khung trễ không đổi. App grid không có
  khác biệt rõ: các khoảng chồng nhau, dù trung vị ms trễ tăng 16%. Mục này
  không là đề xuất.
- `no-app-grid-workspaces` không có tác dụng. Nhãn của nó ghi "no difference".

Round trip trên testbed: Apply recommended, rồi áp dụng 7 mục không có unit,
rồi Restore all. `dconf dump /` trước và sau giống hệt nhau, trừ
`optimize-snapshot`, và theme `-static` đã bị xoá. Hai mục có unit được kiểm
bằng test với backend giả và bằng self-test trên systemd user thật. Bus
testbed không có systemd user manager.

### 5.4 Áp dụng và khôi phục

**Bốn loại action**

| Loại | Áp dụng | Snapshot (lưu trước khi ghi) | Khôi phục |
|---|---|---|---|
| `gsetting` | `set_value(key, đích)` | giá trị cũ, và key có do user đặt không (`get_user_value() !== null`) | user đặt: ghi lại giá trị cũ; mặc định: `reset(key)` |
| `unit` | `StopUnit` + `DisableUnitFiles` qua `org.freedesktop.systemd1` (user manager) | `UnitFileState`, unit có đang active không | `EnableUnitFiles` nếu trước đó enabled; `StartUnit` nếu trước đó active |
| `autostart` | file `~/.config/autostart/<id>.desktop` có `Hidden=true`; dừng tiến trình đang chạy | file đó có tồn tại không, và nội dung cũ | xóa file hoặc ghi lại nội dung cũ; khởi động lại nếu trước đó đang chạy |
| `cursor` | sinh theme tĩnh (mục 5.5), rồi đặt `cursor-theme` | theme cũ, và key có do user đặt không | đặt lại theme cũ, xóa thư mục theme đã sinh |

Builder phải xác định đường khởi động thật của `evolution-alarm-notify`
(unit đang chạy dù ở trạng thái `disabled`). Có thể dùng `autostart`, `unit`
hoặc cả hai, miễn là lần login sau nó không chạy và "Khôi phục" trả về đúng.

**Snapshot**

- Key mới `optimize-snapshot` (kiểu `s`, JSON) trong schema GCM:
  `{"<item id>": [{"action": <chỉ số>, ...giá trị cũ}], ...}`.
- Ghi snapshot **trước** lần ghi đầu tiên của mục (write-ahead). Nếu prefs
  chết giữa chừng, "Khôi phục" vẫn có dữ liệu.
- Áp dụng lại một mục đã có snapshot không ghi đè snapshot cũ.
- Nếu một action lỗi giữa chừng: khôi phục các action đã chạy của mục đó, xóa
  snapshot của mục, hiện lỗi trên dòng.
- Mục đang có hiệu lực nhưng không có snapshot (người dùng tự đặt từ trước):
  switch bật; tắt switch thì `reset` về mặc định. Dòng ghi rõ điều này.

**Trạng thái switch**

- Switch bật khi **mọi** action của mục đang ở giá trị đích. Mục bật một phần
  thì switch tắt và dòng ghi "partly applied".
- Dòng nghe `changed::<key>` của các key liên quan trong lúc trang mở, và gỡ
  khi trang đóng. Trạng thái unit và file đọc lại mỗi khi trang được hiện.

**Hai nút ở đầu trang**

- **Apply recommended (N)**: N là số mục đề xuất chưa có hiệu lực. Dialog liệt
  kê từng mục với đánh đổi, có nút Apply và Cancel. N = 0 thì nút bị khóa.
- **Restore all**: khóa khi không có snapshot. Dialog liệt kê các mục sẽ trả về
  rồi khôi phục chúng.

### 5.5 Theme con trỏ tĩnh

- Đầu vào: theme hiện tại `T` (thư mục `cursors` tìm theo thứ tự
  `~/.local/share/icons`, `~/.icons`, `/usr/share/icons`).
- Đầu ra: `~/.local/share/icons/T-static/`, gồm `index.theme` có `Inherits=T`
  và `cursors/` chứa:
  - mỗi file Xcursor động của `T`, giữ **frame đầu tiên** của từng nominal
    size;
  - **mọi tên** trong `T/cursors` mà file thật của nó là file động (symlink
    như `watch` → `wait`). Nếu bỏ sót, tên đó rơi về `T` qua `Inherits` và vẫn
    động.
- Theme không có file động thì dòng bị khóa ("this pointer theme has no
  animation").
- Bản tĩnh cũ hơn theme gốc (mtime) thì dòng hiện gợi ý bấm lại để sinh lại.
  Trang không tự ghi file khi chỉ mở trang.
- Định dạng Xcursor: header `Xcur`, TOC gồm các entry `(type, subtype, position)`;
  image có type `0xfffd0002`, subtype là nominal size. Chi tiết theo libXcursor.

### 5.6 Giao diện

```
Gnome Optimize
  Changes that make GNOME lighter. Each one only touches your account
  and can be undone.                [Apply recommended (3)] [Restore all]

  Effects & overview
    Faster animations                                        [  ]
      Animation speed: GNOME default → Faster
      Not measured yet · Trade-off: shorter effects
    ...
  Pointer
    Still busy pointer                          Recommended  [  ]
      hsx2-cursor → hsx2-cursor-static (first frame of 13 animated cursors)
      Measured here: 42 ms/s of pointer uploads while busy · Trade-off:
      the busy pointer does not spin
  Background services
    Turn off Remote Desktop                                  [  ]
      Now: 26 MB, 0.1 s CPU since login · Trade-off: no remote access
    ...
  ▸ Measure before/after (frame probe)          ← mặc định đóng
```

- Tiêu đề dòng luôn gọi tên **tối ưu** ("Turn off Remote Desktop"), để switch
  bật luôn nghĩa là "đang tối ưu".
- Nhãn "Recommended" là badge cạnh switch, không phải màu.
- Mục gập chứa nguyên phần probe hiện có (Duration, Note, Status/Start,
  Measure once at next login, Results, How to read).

### 5.7 Failsafe

- Không có code shell mới, nên lỗi trong trang không làm hỏng shell.
- Mọi lệnh D-Bus và file I/O async có try/catch. Lỗi hiện trên dòng, không
  ném ra ngoài trang.
- Snapshot hỏng (JSON lỗi hoặc sai dạng) bị bỏ qua có ghi log. Lúc đó tắt
  switch thì `reset` về mặc định (giống mục không có snapshot).
- Restore một `gsetting` mà schema đã biến mất (gỡ module) thì bỏ qua và
  ghi log.

## 6. Quyết định

### Người dùng đã quyết (2026-12-10)

- Probe: thu gọn thành mục gập ở cuối trang Gnome Optimize.
- Phạm vi được đổi: GNOME settings, settings của suite, user services, con
  trỏ.
- Cách áp dụng: từng toggle, cộng nút "Áp dụng đề xuất" có lưu giá trị cũ và
  nút "Khôi phục".
- Tiêu chuẩn: nhận mục có cơ chế rõ kể cả chưa đo, ghi nhãn đã đo/chưa đo;
  nút đề xuất chỉ bật mục đã đo hoặc gần như không có rủi ro.
- Nguồn đo cho ba mục "Theo testbed": số đo trên testbed headless là đủ để
  đánh dấu đề xuất, với nhãn "Đo trên testbed". Người dùng tự kiểm lại trên
  máy thật bằng mục đo ở cuối trang nếu muốn.

### Quyết định của người viết doc (người dùng đã duyệt cùng spec)

- Danh mục 10 mục ở mục 5.2 và giá trị đích: Faster (4); net 2000 ms; cpu
  3000 ms; 6 thư mục XDG. [sau khi làm] Còn 9 mục: `index-not-on-battery` bị
  bỏ (xem dòng của nó ở mục 5.2).
- Quy tắc "đề xuất" ở mục 5.3, ngưỡng "có tác dụng" (giảm ≥ 20%, 3 lần đo,
  không chồng khoảng); ba mục chờ testbed.
- `index-not-on-battery` không là đề xuất: chưa đo, và khi chạy pin file mới
  chưa tìm được (đánh đổi chức năng).
- Con trỏ tĩnh được coi là đánh đổi hình thức, vì frame đầu vẫn là hình "đang
  bận".
- Con trỏ: sinh bản tĩnh giữ nguyên kiểu hsx2 thay vì đổi sang theme khác.
- Bỏ panel "gợi ý hệ thống" khỏi bản này.
- Không đưa vào danh mục (lợi ích quá nhỏ hoặc có rủi ro): tắt animation hoàn
  toàn (đã có trong Appearance), mutter `experimental-features`, tắt hẳn
  LocalSearch, hover animation của Dash to Panel.

## 7. Kiểm chứng và tiêu chí chấp nhận

**Test tự động** (`gjs -m tests/run.js`, backend giả, GSettings memory backend)

- Mỗi loại action: áp dụng rồi khôi phục cho lại đúng trạng thái cũ, với cả
  key do user đặt và key mặc định.
- Snapshot được ghi trước lần ghi đầu; áp dụng hai lần không đè snapshot.
- Lỗi giữa chừng: các action đã chạy được khôi phục, snapshot của mục bị xóa.
- Switch theo trạng thái thật khi key bị đổi ở nơi khác; "partly applied".
- Theme tĩnh: giữ frame đầu của từng nominal size; mọi symlink trỏ tới file
  động đều có mặt; theme không có file động thì dòng bị khóa.
- Catalog: mọi key trong catalog tồn tại trong schema của nó (static check).

**Testbed** (headless shell qua `shield.sh`, HOME và dconf cách ly)

- Đo bằng probe khi mở overview và app grid 10 lần, cho `animation` 1 và 4,
  và cho `workspaces-in-app-grid` true và false. Đo số redraw/s của top bar
  khi `sysmon-slower` tắt và bật. Ghi số vào catalog. Mục 5.3 quyết định đề
  xuất.
- "Apply recommended" rồi "Restore all": `dconf dump /` trước và sau giống
  nhau, trừ `optimize-snapshot`.

**Tiêu chí chấp nhận**

- AC1. Mở trang là thấy toggle; probe nằm trong mục gập ở cuối, mặc định
  đóng.
- AC2. Với mỗi mục: áp dụng thì giá trị thật bằng đích; khôi phục thì dconf,
  trạng thái unit và file giống hệt trước khi áp dụng.
- AC3. Diff không có file nào chạy trong gnome-shell.
- AC4. Nhãn bằng chứng của mỗi mục khớp với số đã đo; không mục nào ghi "đã
  đo" khi chưa có số.
- AC5. `./tools/check-all.sh` pass; full suite pass.

## 8. Builder tự quyết

- Bố cục widget chi tiết, chữ hiển thị chính xác, cách tách hàm.
- Đường khởi động của `evolution-alarm-notify` và cách chặn nó (mục 5.4).
- LocalSearch có đọc lại setting ngay không. Nếu không, dòng ghi "takes
  effect after the next login". [sau khi làm] Có đọc lại ngay: LocalSearch 3
  nối `changed::index-recursive-directories`, nên dòng không cần ghi chú này.

Đã kiểm tra (reviewer): system monitor của topbar đọc
`system-monitor-next-applet` và khởi động lại timer khi
`changed::*-refresh-time`, nên `sysmon-slower` có hiệu lực ngay.
