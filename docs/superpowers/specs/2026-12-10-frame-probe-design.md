# Probe đo frame-time theo yêu cầu (Gnome Optimize, phần 1)

Ngày: 2026-12-10. Trạng thái: đã duyệt và đã làm. Code đã được merge
(fast-forward) vào `perf/lock-unlock-smoothness`. Sau review cuối, spec được
sửa để khớp với code và với các ruling trong ledger. Người dùng đã xác nhận các
phần sửa này ngày 2026-12-10 (mục 6).

## 1. Mục đích

Người dùng muốn GNOME mượt hơn macOS và muốn mục **Gnome Optimize** trong GCM
chỉ bật những thứ có số đo chứng minh. Báo cáo đánh giá ngày 2026-12-10
(`.git/claude-wip/reports/Tối ưu hiệu năng GNOME 50.md`) chỉ có CPU trung bình:
main thread của gnome-shell 22,5% một core, thread KMS khoảng 382 wakeup/s.
Báo cáo chưa có số frame-time nào. Vì vậy chưa thể biết toggle hay bản sửa nào
làm máy mượt hơn.

Probe này là phần đầu tiên của Gnome Optimize. Người dùng bấm "đo", làm đúng
thao tác thấy giật, rồi nhận số liệu theo từng màn hình. Các số liệu gồm phân
vị frame-time, số frame trễ hạn và số lần main loop bị chặn. Probe chạy trên
session thật vì testbed headless không có 240 Hz thật và không có đường copy
sang HDMI trên NVIDIA.

## 2. Mục tiêu, ngoài phạm vi, phản mục tiêu

**Mục tiêu**

- G1. Người dùng bắt đầu một lần đo N giây từ prefs của GCM. Sau một khoảng
  chờ ngắn để chuyển sang thao tác, probe ghi trong N giây, rồi lưu kết quả.
- G2. Khi không đo, probe không tốn gì: không có handler trên stage, không có
  timer, không có wakeup.
- G3. Trong lúc đo, probe ít ảnh hưởng tới chính thứ nó đo. Probe không cấp
  phát object mỗi frame, và tự đo chi phí của chính nó.
- G4. Lưu 5 kết quả gần nhất kèm ghi chú, để so sánh trước và sau một thay
  đổi. Có nút sao chép JSON.
- G5. Probe không bao giờ làm hỏng shell, lock screen hay suite. Probe có giới
  hạn thời gian cứng và tự dừng khi suite bị disable.
- G6. Có tùy chọn đo một lần ở **lần đăng nhập tiếp theo**. Mục đích là đo
  vài phút đầu sau login, giai đoạn mà 26 unit `update-*` chạy cùng lúc.
  - Probe bắt đầu ghi ngay lúc GCM enable lần đầu trong tiến trình shell,
    không chờ 5 giây.
  - Lần enable sau khi mở khoá không tính là login và không tiêu cờ (xem 5.5).

**Ngoài phạm vi (lần này)**

- Thời điểm ảnh thật sự lên màn hình. Signal `presented` của ClutterStage
  không có trong typelib Clutter-18 (đã kiểm tra bằng GIRepository), nên JS
  không đọc được. Probe đo được frame xong trễ hạn phía CPU, không đo được tới
  photon.
- Lock/unlock và phần đầu của login. Suite bị disable khi khoá (AGENT.md §2.1),
  nên probe sống trong suite không thể đo qua lúc khoá. Lock/unlock đã có probe
  riêng trên testbed (`.git/claude-wip/testbed/probe/shield.js`).
- Quy chi phí cho từng module của suite (bọc callback, monkey-patch
  `GLib.idle_add`). Phần này để lần sau, khi đã có dữ liệu cho thấy cần.
- Toggle tối ưu của Gnome Optimize. Phần này làm sau, dựa trên số đo của probe.
- Chế độ đo nền liên tục. Người dùng đã chọn đo theo yêu cầu, vì chạy nền trái
  với §5.1.

**Phản mục tiêu (dù chạy được vẫn coi là thất bại)**

- Probe tự gây giật nhiều hơn mức nó đo được.
- Còn sót handler, timer hoặc buffer sau khi dừng, hoặc sau một chu kỳ
  khoá/mở. Mỗi lần khoá là một lần disable/enable (§5.2).
- Prefs chạy animation đếm ngược trong lúc đo, làm compositor vẽ thêm và làm
  bẩn số liệu.
- Kết quả trông chính xác hơn thực tế. Mỗi chỉ số phải ghi rõ nó đo cái gì.

## 3. Ràng buộc

- GNOME Shell 50.6, mutter 50 (typelib `Clutter-18`, `Meta-18`). Đã kiểm tra
  trên máy, JS dùng được các thứ sau:
  - Signal của `Clutter.Stage`, đều có `(view, frame)`: `before-update`,
    `prepare-frame`, `before-paint`, `paint-view`, `after-paint`,
    `after-update`, `skipped-paint`.
  - `Clutter.Frame`: `get_count()`, `get_expected_presentation_time()`,
    `get_frame_deadline()`, `has_result()`.
  - Khi làm Task 2, JS không đọc được deadline hay presentation time của
    frame. Probe không dùng hai hàm này; cách đo trễ thay thế nằm ở 5.3.
  - `Clutter.StageView`: `get_refresh_rate()`, `get_layout()`, `get_scale()`.
    `get_layout(rect)` cần một `Mtk.Rectangle` do caller cấp; gọi không tham
    số sẽ ném lỗi.
  - `Meta.MonitorManager.get_logical_monitors()`, rồi
    `LogicalMonitor.get_number()` và `get_monitors()`, rồi
    `Monitor.get_connector()` và `get_display_name()`.
- Quy tắc repo trong AGENT.md:
  - Key chỉ nằm trong schema của GCM và không trùng tên với schema khác.
  - `./tools/check-all.sh` phải xanh.
  - Phải tuân theo §5.1 (idle) và §5.2 (rò rỉ qua enable/disable).
  - Mọi lỗi phải được bắt và ghi log, không được lan ra ngoài.
- Suite bị disable khi khoá và được enable lại khi mở khoá (§2.1).
- Không cần root, không cần công cụ ngoài, không ghi file ngoài dconf.
- Chỉ commit khi người dùng yêu cầu.

## 4. Các phương án đã cân nhắc

| Phương án | Đánh đổi | Kết quả |
|---|---|---|
| A. Đo theo yêu cầu, trong suite, trên session thật | Có số liệu thật của 240/100/60 Hz và đường copy sang HDMI. Không tốn gì khi không đo. Không đo được lock/unlock (§2.1). | **Người dùng chọn** |
| B. Chạy nền liên tục ở dạng nhẹ | Lúc nào cũng có số, nhưng tốn CPU và wakeup thường xuyên, trái §5.1. | Loại |
| C. Chỉ mở rộng probe trên testbed | Không phải viết code sản phẩm, nhưng testbed headless không thấy refresh thật hay đường copy giữa hai GPU. | Loại cho mục đích này. Testbed vẫn dùng để kiểm tra probe (mục 8). |

## 5. Thiết kế

### 5.1 Thành phần

Thư mục mới: `modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/frame-probe/`

| File | Vai trò |
|---|---|
| `stats.js` | Hàm thuần, không import `gi://` nào ngoài kiểu số. Gồm histogram, phân vị, chia bucket theo số vblank, giữ top-N, dựng object kết quả. Test được bằng `gjs` headless. |
| `recorder.js` | `FrameRecorder`: `start({seconds, trigger, note})`, `stop(reason)` trả về kết quả. Chỉ nối signal của stage và timer trong lúc ghi. |
| `subsystem.js` | `FrameProbeSubsystem` có `start()`/`stop()` như các subsystem khác của GCM. Theo dõi key, áp giới hạn, ghi trạng thái và kết quả. |
| `prefs.js` | `buildFrameProbePage(settings)`: trang "Gnome Optimize" trong prefs của GCM. |

Đấu nối: `extension.js` của GCM tạo `FrameProbeSubsystem` ở `#startStep1` (để
tùy chọn G6 bắt đầu sớm nhất có thể) và thêm nó vào danh sách stop trong
`disable()`. `prefs.js` của GCM thêm section `gnome-optimize` vào sidebar.

### 5.2 Settings key (schema `org.gnome.shell.extensions.gnome-customizer-manager`)

| Key | Kiểu, mặc định | Ai ghi | Ý nghĩa |
|---|---|---|---|
| `frame-probe-request` | `s`, `''` | prefs | JSON `{"id": <ms epoch>, "seconds": 60, "note": "..."}` để bắt đầu đo, hoặc `{"id": ..., "stop": true}` để dừng sớm. Extension chỉ xử lý `id` chưa xử lý. |
| `frame-probe-state` | `s`, `''` | extension | JSON `{"id", "phase": "waiting"\|"recording"\|"done"\|"error", "endsAt": <ms epoch>, "error"?}`. Chỉ ghi lúc chuyển pha (tối đa khoảng 3 lần mỗi lần đo). |
| `frame-probe-results` | `s`, `'[]'` | extension | Mảng JSON gồm tối đa 5 kết quả, mới nhất ở đầu. |
| `frame-probe-next-login` | `i`, `0` | prefs đặt, extension xoá | Đo một lần N giây ở lần login tiếp theo. Extension đặt lại 0 ngay khi dùng. |

Quy tắc xử lý request (không cần lưu "id đã xử lý" ở đâu cả):
- Extension chỉ phản ứng với signal `changed::frame-probe-request`. Lúc
  `start()` nó không đọc giá trị đang có trong key. Vì vậy request cũ không
  chạy lại sau mỗi chu kỳ khoá/mở.
- Request có `id` cũ hơn 30 giây so với lúc nhận bị bỏ qua. Trường hợp này xảy
  ra khi prefs ghi lúc GCM đang tắt hoặc shell đang khởi động lại.
- Request bắt đầu đo nhận được khi đang ở pha `waiting` hoặc `recording` bị bỏ
  qua; chỉ request `stop` có tác dụng. Prefs đổi nút Start thành Stop trong hai
  pha này.

Giới hạn do extension áp, không tin giá trị từ prefs:
- `seconds` nằm trong khoảng 10 đến 300.
- Khoảng chờ trước khi ghi cố định 5 giây.
- Ghi chú dài tối đa 80 ký tự.

### 5.3 Ghi gì, ghi thế nào

Mọi buffer được cấp phát một lần lúc `start()` dưới dạng `Float64Array` hoặc
`Uint32Array`. Mỗi frame chỉ ghi số vào mảng đã có, không tạo object. Mỗi
`ClutterStageView` có một slot, tối đa 8 slot. Slot được tạo khi view xuất
hiện lần đầu (view mới khi monitors-changed vẫn được theo dõi). View thứ 9
trở đi bị bỏ qua và được đếm vào `viewsDropped`.

`monitors-changed` dựng lại mọi stage view, nên mỗi màn hình có view mới.
- Sau `monitors-changed`, mọi slot được đánh dấu trống.
- View cũ vẽ lại thì slot của nó hết trống.
- View mới cùng connector và cùng refresh rate nhận lại slot trống đó, nên mỗi
  màn hình vẫn chỉ có một dòng. Frame dở của view cũ và mốc vblank cuối bị bỏ.
- View mới có refresh rate khác thì có slot riêng, vì ngân sách frame khác.
- Hai view cùng sống của một connector (mirror) không bao giờ dùng chung slot.

**Theo từng view (màn hình):**

- **Frame CPU time** = thời điểm `after-paint` (handler `connect_after`) trừ
  thời điểm `before-update`, tính bằng µs.
  - Chỉ số này không gồm callback `new-frame` của timeline, vì chúng chạy
    trước `before-update`.
  - Ghi vào histogram bin 0,1 ms từ 0 đến 50 ms, cộng một bin tràn.
  - Từ histogram suy ra p50/p95/p99, cộng max chính xác.
  - Tên hiển thị: "thời gian main thread cho frame". Không gọi là frame-time
    đầy đủ.
- **Trễ hạn** = frame CPU time lớn hơn ngân sách một refresh
  interval, `1e6 / view.get_refresh_rate()` µs. Kết quả ghi
  `lateBasis: "budget"`.
  - Lý do: JS không đọc được deadline (mục 3).
  - Một frame tốn CPU hơn một refresh interval thì không kịp vblank kế tiếp.
    Vì vậy số này là **chặn dưới** của số frame rớt.
  - Frame rớt vì dispatch trễ hoặc vì GPU, nhưng có CPU time ngắn, không bị
    đếm ở đây. Chúng chỉ hiện ra ở khoảng cách vblank k ≥ 2 và ở main loop bị
    chặn.
  - Đếm số frame trễ và tổng phần vượt (`lateMs` = CPU time − ngân sách).
  - View có refresh rate không biết, ≤ 0 hoặc không hữu hạn: frame được đếm
    vào `noTiming`, không tính trễ, không tính khoảng cách vblank.
- **Khoảng cách vblank** = thời điểm `after-paint` của frame
  này trừ của frame trước trên cùng view, chia cho refresh interval, làm tròn
  thành k. Khoảng ≤ 0 bị bỏ qua.
  - Ghi histogram k theo bucket: 1, 2, 3, 4, 5–8, 9–16, 17 trở lên.
  - Diễn giải trong UI: k = 2 đến 4 nhiều khả năng là rớt frame giữa một
    chuyển động liên tục. Khoảng lớn hơn có thể chỉ là màn hình đứng yên. Đây
    là INFERENCE và UI phải ghi đúng như vậy.
- **Top 10 frame tệ nhất** theo CPU time, lưu trong mảng cố định. Mỗi frame
  gồm:
  - thời điểm tương đối;
  - CPU time;
  - ba pha: `before-update`→`prepare-frame` (update/layout),
    `prepare-frame`→`before-paint`, `before-paint`→`after-paint` (paint);
  - phần vượt ngân sách (`lateMs`);
  - sự kiện gần nhất trong vòng 500 ms trước đó.
- Đếm `skipped-paint`.
- Thông tin view: connector và tên hiển thị.
  - Ghép `view.get_layout()` với `Main.layoutManager.monitors[i]` theo toạ độ,
    rồi `LogicalMonitor.get_number() === i`, rồi `get_monitors()[0]`.
  - Không ghép được thì dùng toạ độ làm nhãn.
  - Kèm refresh Hz và scale.

**Main loop bị chặn:**

- Trong lúc ghi có một timer `GLib.PRIORITY_HIGH` chạy mỗi 4 ms.
- Độ trễ = lúc chạy thực tế trừ lúc dự kiến. Độ trễ từ 8 ms trở lên được ghi
  vào histogram theo các mốc 8, 16, 33, 50, 100, 200 ms, kèm max, tổng thời
  gian bị chặn và top 10 lần chặn (thời điểm, độ dài, sự kiện gần nhất).
- Lần chặn không trùng frame chậm nào có thể là GC hoặc callback không vẽ.
  Đây là HYPOTHESIS; UI chỉ ghi "không rõ nguồn".

**Sự kiện để đối chiếu** (ring buffer tối đa 256 mục, mỗi mục gồm mã sự kiện
và thời điểm):

- overview `showing`/`hidden`
- `active-workspace-changed`
- `window-created`
- `notify::focus-window`
- `monitors-changed`

Kết quả có số đếm cho từng loại sự kiện.

**Chi phí của chính probe:**

- Cộng dồn µs bên trong mọi handler của probe, rồi báo theo % thời gian ghi.
  Con số này không gồm chi phí đánh thức main loop của timer 4 ms. Trên
  testbed (AC2), phần đó thêm khoảng 0,5 điểm % CPU shell. Vì vậy UI ghi
  "Probe handlers X% of the run, 4 ms timer wakeups not counted".
- Báo CPU của tiến trình shell trong lúc đo, lấy delta `utime+stime` của
  `/proc/self/stat`. Probe trên testbed đã làm cách này. Số tick mỗi giây là
  `AT_CLKTCK` trong `/proc/self/auxv` (giá trị của `sysconf(_SC_CLK_TCK)`),
  đọc một lần ở lần đo đầu, không spawn tiến trình; thiếu hoặc lạ thì dùng 100.
- Nếu chi phí probe vượt 2% thời gian ghi, kết quả bị gắn cờ "probe tốn nhiều,
  số liệu kém tin cậy". Ngưỡng 2% là đề xuất, không lấy từ nguồn nào.

### 5.4 Kết quả (một phần tử của `frame-probe-results`)

```json
{
  "v": 1, "id": 1765350000000, "note": "trước khi tắt LocalSearch",
  "trigger": "manual | login",
  "startedAt": "2026-12-10T10:40:12+07:00", "seconds": 60,
  "stoppedBy": "time | user | disable | error", "error": null,
  "shell": "50.6", "shellCpuPct": 21.4, "probeSelfPct": 0.6, "unreliable": false,
  "lateBasis": "budget", "viewsDropped": 0,
  "monitors": [{
    "connector": "eDP-1", "name": "...", "refreshHz": 239.9, "scale": 1.333,
    "frames": 9120, "skipped": 3,
    "cpuMs": {"p50": 0.9, "p95": 2.1, "p99": 3.8, "max": 14.2},
    "late": {"count": 41, "pct": 0.45, "sumMs": 120.3},
    "vblankGaps": {"1": 8800, "2": 210, "3": 40, "4": 12, "5-8": 30, "9-16": 10, "17+": 17},
    "worst": [{"t": 12.31, "cpuMs": 14.2, "updateMs": 9.8, "prepareMs": 0.4, "paintMs": 4.0, "lateMs": 10.1, "event": "overview-showing"}]
  }],
  "stalls": {"8": 12, "16": 5, "33": 2, "50": 1, "100": 0, "200": 0, "maxMs": 61, "totalMs": 310,
             "worst": [{"t": 33.02, "ms": 61, "event": null}]},
  "events": {"overview": 4, "workspace": 6, "windowCreated": 1, "focus": 9, "monitors": 0}
}
```

Kích thước mỗi kết quả khoảng 2–4 KB, nên 5 kết quả nằm vừa một key dconf.

### 5.5 Luồng

```
prefs: Start  → set frame-probe-request {id, seconds, note}
shell: đọc request (changed::) → kiểm tra (đang khoá? id đã xử lý? giá trị hợp lệ?)
       → state {phase: waiting, endsAt}
       → sau 5 s: recorder.start() → state {phase: recording, endsAt}
       → sau N s: recorder.stop('time') → stats → prepend vào results (giữ 5)
       → state {phase: done} → Main.notify một dòng tóm tắt
prefs: thấy results đổi → vẽ lại danh sách
Stop sớm: request {stop: true} → recorder.stop('user') → lưu kết quả dở dang
disable(): recorder.stop('disable') → lưu kết quả dở dang trong một idle
       PRIORITY_LOW chạy một lần, không notify
enable() lần đầu của tiến trình shell: nếu frame-probe-next-login > 0
       và màn hình không khoá → đặt lại 0 → đo N giây ngay, không chờ,
       trigger 'login' (đang khoá thì giữ key cho lần login sau)
```

Nhận biết "lần đầu của tiến trình shell": dùng một cờ trên `globalThis`, ví dụ
`globalThis.__alienwareFrameProbeBooted`.
- Cờ được đặt ở lần `start()` đầu tiên của subsystem và sống suốt tiến trình
  shell.
- Lần enable sau mỗi lần mở khoá thấy cờ đã có, nên không đo và không tiêu
  `frame-probe-next-login`.

Lưu kết quả trong `disable()` khi đang khoá:
- Theo §2.1, LockChromeFade hoãn teardown thật tới khi màn đã đen
  (`active-changed`) hoặc sau 1600 ms. Vì vậy `disable()` của GCM chạy lúc
  không còn gì hiển thị.
- Việc phải làm gồm dừng handler, tính phân vị từ histogram (vài trăm bin mỗi
  view), `JSON.stringify` khoảng 3 KB và một lần `set_string`. GSettings gửi
  thay đổi cho dconf service qua D-Bus, không chờ ghi đĩa.
- Chọn ghi đồng bộ trong `disable()`, và đo chi phí ở AC5. Nếu đo thấy vượt
  2 ms, chuyển sang ghi trong một idle `PRIORITY_LOW`, chấp nhận mất kết quả
  dở dang nếu shell bị kill trước khi idle chạy.
- AC5 đo được `stop()` mất 2,0–2,5 ms trên testbed. Phần
  lớn nằm ở `recorder.stop` (~0,9 ms) và lần ghi results (~0,8 ms). Code đã
  chuyển sang idle `PRIORITY_LOW`. Đo lại, `stop()` còn 0,4–1,0 ms.

Timer chốt chặn: tại `delay + seconds + 5 s`, nếu recorder vẫn còn chạy thì
gọi `stop('time')`.

### 5.6 Giao diện prefs

GCM có section mới trong sidebar tên **Gnome Optimize**. Chuỗi UI viết bằng
tiếng Anh qua `_()`, giống phần còn lại của GCM.

```
┌ Gnome Optimize ──────────────────────────────────────────────┐
│ Smoothness probe                                              │
│  Duration                       [ 60 s            ▾ ]          │
│  Note                           [ before disabling X      ]   │
│  [ Start ]   Starts 5 s after you press it. Switch to the     │
│              screen and do what feels janky.                   │
│  Status: Recording until 10:41:17 (no live countdown)          │
│  Measure once at next login     [ off ]                        │
│                                                                │
│ Results (last 5)                    [ Copy JSON ] [ Clear ]    │
│  ▸ 10:40 · 60 s · before disabling X                           │
│     eDP-1 p99 3.8 ms · late 0.45% · stalls ≥50 ms: 1           │
│  ▾ 10:31 · 60 s · baseline                                     │
│     eDP-1  240 Hz  p50 0.9  p95 2.1  p99 3.8  max 14.2 ms       │
│            late 41 (0.45%) · vblank gaps 2–4: 262              │
│     HDMI-1 100 Hz  ...                                         │
│     DP-1    60 Hz  ...                                         │
│     Main loop blocked ≥16 ms: 5 · max 61 ms                    │
│     Worst moments: 12.3 s overview-showing 14.2 ms (update 9.8)│
│     Probe handlers 0.6% of the run, 4 ms timer wakeups not     │
│     counted · shell CPU 21.4% of one core                      │
└────────────────────────────────────────────────────────────────┘
```

Status chỉ được cập nhật khi `frame-probe-state` đổi, không cập nhật mỗi giây.
Trong lúc đo, nút Start đổi thành Stop.

Báo khi shell không trả lời (commit 49a1b0f):
- Lý do: trước khi đăng nhập lại, shell vẫn chạy code cũ. Code cũ không đọc
  `frame-probe-request`, nên bấm Start trông như không có gì xảy ra.
- Bấm Start hoặc Stop thì prefs bật một timer 3 giây, chạy một lần.
- Shell đã trả lời khi state đổi như sau:
  - với Start: state mang đúng `id` của request (`waiting`, hoặc
    `error: "locked"`);
  - với Stop: state đổi sang bất kỳ giá trị mới nào.
- Hết 3 giây mà chưa có trả lời, Status ghi "No answer from GNOME Shell…" và
  khuyên đăng nhập lại.
- Timer bị gỡ khi có trả lời, khi bấm lần nữa, hoặc khi trang bị huỷ. Khi
  không bấm gì, prefs không có timer nào.

### 5.7 Failsafe

- Mọi handler của probe (frame, sự kiện, timer 4 ms) bọc toàn bộ thân trong
  `try/catch`, kể cả lần đọc đồng hồ. Lỗi đầu tiên gọi `stop('error')`, ghi
  `error` vào kết quả và `logError`; lỗi không bao giờ lọt ra emission.
- `stop()` idempotent. Nó gỡ mọi handler và source, rồi bỏ tham chiếu tới
  buffer. Probe không patch prototype nào, không có vfunc override, và không có
  closure nào sống quá `stop()`.
- Request nhận được lúc đang khoá (`Main.sessionMode.isLocked`) thì bị từ chối,
  với state `error: "locked"`.
- JSON hỏng trong key thì bị bỏ qua và ghi log. Kết quả cũ không bao giờ bị
  xoá do lỗi parse; khi đó extension ghi một mảng mới.
- Khi đọc `frame-probe-results`, phần tử `v: 1` thiếu `id` số, mảng
  `monitors` hoặc object `stalls` bị bỏ như phần tử hỏng.
- `error` trong state chỉ được dịch khi là một trong 4 mã đã biết (key riêng
  của bảng, không lấy từ prototype); mã khác hiện nguyên văn.

## 6. Người dùng đã quyết

- Gnome Optimize có phạm vi C: thay đổi per-user, đảo ngược được, kèm panel gợi
  ý lệnh hệ thống. Probe là phần đầu tiên.
- Probe đo theo yêu cầu (phương án A), không chạy nền.
- Ngày 2026-12-10, sau khi làm xong, người dùng xác nhận:
  - "Trễ" tính theo ngân sách CPU (`lateBasis: "budget"`). Số này là chặn
    dưới của số frame rớt (5.3), và UI ghi là "over budget". Khi làm, JS không
    đọc được deadline của frame.
  - Kết quả dở dang khi `disable()` được lưu trong một idle `PRIORITY_LOW`
    (5.5). Lưu đồng bộ đo được 2,0–2,5 ms, vượt ngưỡng 2 ms. Nếu shell bị kill
    trước khi idle chạy thì mất lần đo bị cắt.
  - AC4 dùng busy-wait 20 ms, và AC4b ghi lại giới hạn chặn dưới (mục 8).
  - AC5b đạt khi chạy bằng một tiến trình shell mới của `shield.sh`, thay cho
    `login.sh`.

### Quyết định của người viết doc (đã duyệt cùng spec)

- "Đo lần sau" chỉ áp dụng cho lần login tiếp theo, không cho lần mở khoá.
- Request chỉ chạy khi key đổi, hết hạn sau 30 giây, và không xếp hàng.
- Ngưỡng 2% chi phí probe để gắn cờ "kém tin cậy".
- Giao diện viết bằng tiếng Anh như phần còn lại của GCM.

## 7. Builder tự quyết (ghi lại khi làm)

- Lấy icon và tên section ở đâu.
- Cách bố trí bin histogram, miễn đủ độ phân giải 0,1 ms dưới 50 ms.
- Tinh chỉnh chu kỳ timer chặn (2–4 ms) sau khi đo chi phí trên testbed.
- Câu chữ của notification và của các dòng tóm tắt.
- Đường fallback khi ghép view với connector thất bại.
- Có tái sử dụng `recorder.js` cho script testbed hay không. Không bắt buộc.

## 8. Kiểm chứng và tiêu chí chấp nhận

**Test đơn vị** (`tests/test-frame-probe-stats.js`, chạy bằng
`gjs -m tests/run.js`):

- Phân vị lấy từ histogram khớp với phân vị tính từ mảng thô, sai số tối đa
  0,1 ms.
- Bucket k và top-N đúng.
- Kết quả được cắt còn 5.
- Ghi chú bị cắt ở 80 ký tự.
- Gặp JSON hỏng thì không ném lỗi.

**Testbed** (`.git/claude-wip/testbed/shield.sh`, dconf riêng; không bao giờ
chạy trên session thật):

- **AC1.** Khi không đo, số handler trên `global.stage` và số GLib source của
  probe đều bằng 0, cả trước và sau một lần đo.
- **AC2.** Đo 60 giây khi idle, kèm một animation cưỡng bức như probe testbed
  cũ. Ghi lại `probeSelfPct`; ngưỡng mục tiêu dưới 2%.
- **AC3.** Chèn một lần chặn 60 ms (busy-wait trong một idle). Probe báo một
  lần chặn 56–68 ms.
- **AC4.** Chèn busy-wait 20 ms vào `before-paint` trên view
  60 Hz (ngân sách 16,7 ms). Ít nhất 90% số frame bị ảnh hưởng phải được đếm
  là vượt ngân sách. Kết quả: 484/484.
  - Bản gốc dùng 10 ms để kiểm chứng `get_frame_deadline()`. Theo cách tính
    ngân sách, frame 10 ms trên 60 Hz là đúng hạn theo định nghĩa, nên AC4 gốc
    không còn áp dụng.
- **AC4b.** Chạy lại với 10 ms để ghi lại giới hạn chặn dưới.
  Kết quả: số trễ trên 60 Hz bằng 0. Phần frame bị mất hiện ra ở khoảng cách
  vblank k = 3 trên view 240 Hz (593 lần) và ở main loop bị chặn.
- **AC5.** Gọi disable giữa lúc đo, hoặc chạy một chu kỳ khoá thật bằng
  shield.sh. Kết quả dở dang phải được lưu với `stoppedBy: "disable"`, và AC1
  vẫn phải đúng. Sau 3 chu kỳ khoá, số node trong heap dump của probe không
  tăng. Thời gian của `FrameProbeSubsystem.stop()` khi đang đo phải dưới 2 ms
  (xem 5.5).
- **AC5b.** Đặt `frame-probe-next-login`, rồi chạy một chu kỳ khoá/mở trước
  login mới. Cờ không bị tiêu và không có lần đo nào. Sau một login mới của
  testbed (`login.sh`), có đúng một kết quả với `trigger: "login"` và cờ trở
  về 0. Đã chạy bằng một tiến trình shell mới của `shield.sh` với key đặt sẵn,
  thay cho `login.sh`. Cờ boot là theo tiến trình, nên hai cách cho cùng kết
  quả.
- **AC5c.** Ghi một request có `id` cũ 60 giây, và một request bắt đầu đo khi
  đang ghi. Cả hai đều bị bỏ qua. Chạy một chu kỳ khoá/mở với request cũ vẫn
  nằm trong key; request không chạy lại.
- **AC6.** Chạy lại các test lỗi cưỡng bức hiện có của shieldFx sau khi đấu
  nối. Không được hỏng gì.

**Repo:**

- **AC7.** `./tools/check-all.sh` xanh. Allowlist chỉ được thêm khi có lý do,
  và lý do phải ghi trong commit.

**Máy thật** (người dùng tự làm, sau re-login để chạy code mới):

- Một lần đo 60 giây với các thao tác thường ngày. Ghi lại `probeSelfPct` và
  ba màn hình. Kết quả này là baseline cho Gnome Optimize.
