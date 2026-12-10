# Probe đo frame-time theo yêu cầu: kế hoạch thực hiện

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Thêm vào GCM một probe đo frame-time theo yêu cầu trên session thật. Probe nằm trong section prefs mới **Gnome Optimize** và lưu 5 kết quả gần nhất.

**Architecture:** Thư mục mới `subsystems/frame-probe/` có 4 file logic và 1 file UI.
- `stats.js` và `format.js`: hàm thuần.
- `recorder.js`: ghi frame từ signal của stage, mọi phụ thuộc được truyền vào.
- `controller.js`: xử lý request/pha/timer/kết quả qua một object settings truyền vào.
- `subsystem.js`: lớp mỏng nối `Main`/`global` vào controller.
- `prefs.js`: trang UI.

Bốn file logic không import `resource:///org/gnome/shell/...`, nên test headless được bằng `gjs`. Chỉ `subsystem.js` và `prefs.js` cần shell/GTK; hai file này được kiểm trên testbed.

**Tech Stack:** GJS (ESM), GNOME Shell 50.6, mutter 50 (`Clutter-18`, `Meta-18`), Gio.Settings, libadwaita (prefs), test runner `tests/run.js`, testbed headless `.git/claude-wip/testbed/shield.sh`.

**Spec:** `/home/alienware/.local/share/gnome-shell/extensions/alienware-hsx2coder-gnome@hsx2coder.github.com/docs/superpowers/specs/2026-12-10-frame-probe-design.md`. Người làm PHẢI đọc spec trước.

Đường dẫn trong kế hoạch tính từ gốc repo. `GCM` = `modules/alienware-gnome-customizer-manager@hsx2coder`. `FP` = `GCM/subsystems/frame-probe`. `TB` = `/home/alienware/.local/share/gnome-shell/extensions/alienware-hsx2coder-gnome@hsx2coder.github.com/.git/claude-wip/testbed`.

## Global Constraints

- Thư mục repo chính là code mà shell thật đang chạy. KHÔNG làm việc trong đó.
  - Dùng `superpowers:using-git-worktrees` để tạo worktree tại `/tmp/claude-1000/s/017278429852/scratchpad/wt-frame-probe`.
  - Branch là `feat/frame-probe`, tạo từ `529166b` (HEAD của `perf/lock-unlock-smoothness`). Probe phải test chung với bản sửa lock, và cả hai cùng sửa `GCM/extension.js`.
  - Ngay sau khi tạo worktree, chạy `touch` mọi `gschemas.compiled`. Nếu không, `check-all.sh` báo STALE do mtime khi checkout.
- Git:
  - Mỗi task kết thúc bằng một commit trên `feat/frame-probe`.
  - Commit message theo kiểu repo (`feat(frame-probe): …`) và kết thúc bằng dòng `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  - KHÔNG push, KHÔNG merge.
- Sửa code bằng tool `Edit`/`Write`, không dùng `sed -i`.
- Chỉ dùng API đã kiểm ở spec §3:
  - Signal của stage: `before-update`, `prepare-frame`, `before-paint`, `after-paint` (`connect_after`), `skipped-paint`, đều có `(stage, view, frame)`.
  - `Clutter.Frame`: `get_expected_presentation_time()`, `get_frame_deadline()`.
  - `ClutterStageView`: `get_refresh_rate()`, `get_layout()`, `get_scale()`.
  - Monitor: `Meta.MonitorManager` → `LogicalMonitor.get_number()`/`get_monitors()` → `Monitor.get_connector()`/`get_display_name()`.
- Key chỉ nằm trong schema `org.gnome.shell.extensions.gnome-customizer-manager`, đúng 4 key: `frame-probe-request`, `frame-probe-state`, `frame-probe-results`, `frame-probe-next-login`. Code gọi key bằng chuỗi literal để các tool check nhìn thấy.
- Giá trị cố định (spec §5): seconds 10–300 (mặc định 60); delay 5000 ms; timer chốt chặn = delay + seconds + 5000 ms; ghi chú ≤ 80 ký tự; request lệch hơn 30000 ms so với `Date.now()` bị bỏ; giữ 5 kết quả; top 10; ring sự kiện 256; tối đa 8 view; histogram bin 0,1 ms từ 0 đến 50 ms cộng một bin tràn; timer chặn 4 ms, ngưỡng 8 ms, mốc 8/16/33/50/100/200 ms; cửa sổ sự kiện 500 ms; `unreliable` khi `probeSelfPct > 2`.
- Khi không đo: 0 handler của probe trên stage và nguồn sự kiện, 0 GLib source. `liveHandles()` (Task 2) là thước đo.
- Handler mỗi frame không được cấp phát object hoặc mảng. Buffer là typed array cấp phát lúc `start()`.
- Mọi handler bọc `try/catch`. Lỗi đầu tiên đi tới `stop('error')`. Lỗi không bao giờ lan ra shell.
- AGENT.md:
  - §2.1: KHÔNG thêm `unlock-dialog` vào session-modes.
  - §5.1: không timer, không công việc khi không đo.
  - §5.2: không patch prototype, không vfunc override, không closure sống sau `stop()`.
- `./tools/check-all.sh` phải in `ALL CHECKS PASSED` ở cuối mỗi task có sửa code.
- Prefs không có animation hoặc đếm ngược. Status chỉ đổi khi `frame-probe-state` đổi.
- Chuỗi UI trong prefs viết bằng tiếng Anh, bọc trong `_()`.
  - `format.js` dùng chung cho shell và prefs nên không có gettext; chuỗi của nó là tiếng Anh không dịch.
  - GCM phía shell vốn không dùng gettext.
- Testbed:
  - Chỉ chạy qua `bash $TB/shield.sh <label> [cycles]` với `SRC=<worktree>`, `XDG_SESSION_ID` giả, HOME/XDG riêng (script đã lo).
  - KHÔNG bao giờ chạy hai shell testbed cùng lúc.
  - Trước và sau mỗi lần chạy, ghi lại mtime của `~/.config/dconf/user`.
  - Sau mỗi lần chạy, kiểm `loginctl show-session 4 -p LockedHint` phải là `LockedHint=no`.
  - Eval là lời gọi D-Bus có timeout 30 s, nên mỗi chunk `//---` phải chờ dưới 25 s. Chờ lâu hơn thì chia thành nhiều chunk.

## Review Focus

1. Frame không có deadline hoặc presentation time (giá trị ≤ 0, ví dụ frame đầu hay monitor ảo). Kỳ vọng: không NaN, không tính trễ, đếm vào `noTiming`. Test ở Task 2.
2. View xuất hiện giữa lúc đo (cắm màn hình), hoặc view thứ 9. Kỳ vọng: view mới có slot riêng; view thứ 9 bị bỏ qua và đếm vào `viewsDropped`; không ném lỗi. Test ở Task 2.
3. `before-update` không có `after-paint` theo sau (frame không vẽ, `skipped-paint`). Kỳ vọng: thời gian đó không bị cộng vào frame kế tiếp. Test ở Task 2.
4. `frame-probe-results` hỏng hoặc bị sửa tay (không phải mảng, phần tử thiếu field). Kỳ vọng: shell và prefs không ném lỗi; phần tử hỏng bị bỏ; prefs vẫn vẽ được. Test ở Task 1 (`parseResults`) và Task 5 (`detailLines`).
5. Màn hình khoá trong 5 s chờ (pha `waiting`). Kỳ vọng: không ghi kết quả rỗng, không còn timer, state là `{phase: 'error', error: 'disabled'}`. Test ở Task 3.

---

### Task 1: Hàm thống kê thuần (`stats.js`)

**Files:**
- Create: `FP/stats.js`
- Test: `tests/test-frame-probe-stats.js`

**Interfaces:**
- Consumes: không có.
- Produces (mọi task sau import từ `./stats.js`):
  - `LIMITS`: object đóng băng, gồm `minSeconds 10`, `maxSeconds 300`, `defaultSeconds 60`, `delayMs 5000`, `guardExtraMs 5000`, `noteMax 80`, `staleMs 30000`, `keepResults 5`, `topN 10`, `eventRing 256`, `eventWindowMs 500`, `maxViews 8`, `stallPeriodMs 4`, `stallMinMs 8`, `unreliablePct 2`.
  - `VBLANK_KEYS = ['1','2','3','4','5-8','9-16','17+']`, `STALL_EDGES_MS = [8,16,33,50,100,200]`.
  - `vblankBucketIndex(k: number): number`: k ≤ 1 cho 0, … k ≥ 17 cho 6.
  - `stallBucketIndex(ms: number): number`: chỉ số của mốc lớn nhất ≤ ms, trả về −1 khi ms < 8.
  - `class Histogram`:
    - `constructor(binUs = 100, maxUs = 50000)`, `add(us)`, `count`, `maxMs`, `percentileMs(p)`.
    - Phân vị theo nearest-rank, sai số tối đa 0,1 ms, không vượt `maxMs`.
    - Giá trị trong bin tràn: phân vị trả `maxMs`.
  - `class TopN`:
    - `constructor(n, width)`, `rows: Float64Array(n*width)`.
    - `claim(score): number` trả về chỉ số hàng để người gọi ghi vào, hoặc −1 nếu score không lọt top. Khi đầy, `claim` thay hàng có score nhỏ nhất.
    - `order(): number[]` trả về các chỉ số hàng đã dùng, theo score giảm dần. Hàm này chỉ gọi lúc `stop`.
  - `parseRequest(text, nowMs)` trả về một trong:
    - `{kind:'start', id, seconds, note}`: seconds được ép vào khoảng 10–300; note cắt ở 80 ký tự, không phải chuỗi thì thành `''`.
    - `{kind:'stop', id}`.
    - `{kind:'ignore', reason}`, reason là `'empty'`, `'malformed'` hoặc `'stale'`.
    - `id` phải là số hữu hạn. `seconds` không phải số thì là `'malformed'`. `|nowMs − id| > 30000` thì là `'stale'`.
  - `parseResults(text): object[]`: JSON hỏng hoặc không phải mảng cho `[]`. Chỉ giữ phần tử là object có `v === 1`.
  - `pushResult(list, result, keep = 5): object[]`: thêm `result` vào đầu, cắt còn `keep`.

- [ ] **Step 1: Viết test lỗi** `tests/test-frame-probe-stats.js` (export default mảng `[name, fn]`, có `assert`/`eq` riêng như `tests/test-gpu-reader.js`):

```js
import {LIMITS, Histogram, TopN, vblankBucketIndex, stallBucketIndex, parseRequest, parseResults, pushResult}
    from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/frame-probe/stats.js';
const NOW = 1765350000000;
export default [
    ['histogram percentiles within 0.1 ms of exact', () => {
        const h = new Histogram(); const raw = []; let x = 12345;
        for (let i = 0; i < 5000; i++) { x = (x * 1103515245 + 12345) % 2147483648; const us = 200 + (x % 30000); raw.push(us); h.add(us); }
        raw.sort((a, b) => a - b);
        for (const p of [50, 95, 99]) {
            const exact = raw[Math.ceil(p / 100 * raw.length) - 1] / 1000;
            assert(Math.abs(h.percentileMs(p) - exact) <= 0.1, `p${p} ${h.percentileMs(p)} vs ${exact}`);
        }
        eq(h.maxMs, raw.at(-1) / 1000, 'max exact'); eq(h.count, 5000, 'count');
    }],
    ['histogram overflow reports exact max', () => {
        const h = new Histogram(); h.add(1000); h.add(80000);
        eq(h.maxMs, 80, 'max'); eq(h.percentileMs(99), 80, 'p99 in overflow');
    }],
    ['vblank buckets', () => eq([1, 2, 3, 4, 5, 8, 9, 16, 17, 400, 0].map(vblankBucketIndex), [0, 1, 2, 3, 4, 4, 5, 5, 6, 6, 0], 'k')],
    ['stall buckets', () => eq([7.9, 8, 15.9, 16, 33, 49, 50, 99, 100, 200, 5000].map(stallBucketIndex), [-1, 0, 0, 1, 2, 2, 3, 3, 4, 5, 5], 'ms')],
    ['top-N keeps the largest in order', () => {
        const t = new TopN(10, 2);
        for (let i = 1; i <= 100; i++) { const r = t.claim(i); if (r >= 0) t.rows[r * 2] = i; }
        eq(t.order().map(r => t.rows[r * 2]), [100, 99, 98, 97, 96, 95, 94, 93, 92, 91], 'top');
        eq(t.claim(5), -1, 'too small');
    }],
    ['request start is clamped', () => {
        eq(parseRequest(JSON.stringify({id: NOW, seconds: 5, note: 'x'.repeat(100)}), NOW), {kind: 'start', id: NOW, seconds: 10, note: 'x'.repeat(80)}, 'low');
        eq(parseRequest(JSON.stringify({id: NOW, seconds: 999}), NOW), {kind: 'start', id: NOW, seconds: 300, note: ''}, 'high');
    }],
    ['request stop', () => eq(parseRequest(JSON.stringify({id: NOW, stop: true}), NOW), {kind: 'stop', id: NOW}, 'stop')],
    ['request ignored: empty, malformed, stale', () => {
        eq(parseRequest('', NOW).reason, 'empty', 'empty');
        eq(parseRequest('{', NOW).reason, 'malformed', 'json');
        eq(parseRequest(JSON.stringify({id: NOW, seconds: 'a'}), NOW).reason, 'malformed', 'seconds');
        eq(parseRequest(JSON.stringify({id: NOW - 30001, seconds: 60}), NOW).reason, 'stale', 'old');
        eq(parseRequest(JSON.stringify({id: NOW + 30001, seconds: 60}), NOW).reason, 'stale', 'future');
    }],
    ['results: malformed key and bad entries dropped', () => {
        eq(parseResults('nope'), [], 'json'); eq(parseResults('{}'), [], 'object');
        eq(parseResults(JSON.stringify([{v: 1, id: 1}, 3, null, {v: 2}, 'x'])).length, 1, 'entries');
    }],
    ['results: newest first, keep 5', () => {
        let l = []; for (let i = 1; i <= 7; i++) l = pushResult(l, {v: 1, id: i});
        eq(l.map(r => r.id), [7, 6, 5, 4, 3], 'order'); eq(LIMITS.keepResults, 5, 'limit');
    }],
];
```

- [ ] **Step 2: Chạy test, phải FAIL**
  - Lệnh: `gjs -m tests/run.js tests/test-frame-probe-stats.js`
  - Kỳ vọng: `FAIL … load error` vì `stats.js` chưa tồn tại.
- [ ] **Step 3: Viết `FP/stats.js`** theo Interfaces ở trên.
  - Không import gì ngoài các file trong `FP/`.
  - `Histogram` dùng `Uint32Array` cho các bin, cộng một bộ đếm tràn.
- [ ] **Step 4: Chạy lại test, phải PASS**
  - Lệnh: như Step 2.
  - Kỳ vọng: `10 passed, 0 failed`.
- [ ] **Step 5: Chạy check-all**
  - Lệnh: `./tools/check-all.sh`
  - Kỳ vọng: `ALL CHECKS PASSED`.
- [ ] **Step 6: Commit** `FP/stats.js` và `tests/test-frame-probe-stats.js`, message `feat(frame-probe): add pure stats helpers`.

---

### Task 2: Bộ ghi frame (`recorder.js`)

**Files:**
- Create: `FP/recorder.js`
- Test: `tests/test-frame-probe-recorder.js`

**Interfaces:**
- Consumes: Task 1 (`LIMITS`, `Histogram`, `TopN`, `vblankBucketIndex`, `stallBucketIndex`, `VBLANK_KEYS`, `STALL_EDGES_MS`).
- Produces:
  - `liveHandles(): number`: tổng số handler và timer đang nối của mọi recorder trong module.
  - `readProcSelfTicks(): number`: `utime + stime` đọc từ `/proc/self/stat`. Trường thứ 2 nằm trong ngoặc, nên phải tách sau dấu `)` cuối.
  - `class FrameRecorder`:
    - Constructor nhận `{stage, describeView, events = [], now = GLib.get_monotonic_time, timers = <GLib PRIORITY_HIGH>, readCpuTicks = readProcSelfTicks, ticksPerSec = 100, onError = () => {}}`.
    - `stage`: có `connect`, `connect_after`, `disconnect`.
    - `describeView(view)` trả về `{connector, name, refreshHz, scale}`.
    - Mỗi phần tử của `events` có dạng `{name, group, target, signal}`, trong đó `group` là `'overview'|'workspace'|'windowCreated'|'focus'|'monitors'`.
    - `timers` có dạng `{add(ms, fn) → id, remove(id)}`; `fn` trả `true` để lặp lại.
    - `start({seconds})`: cấp phát buffer, nối 5 signal của stage (`after-paint` qua `connect_after`) và mọi `events`, thêm 1 timer chặn 4 ms.
    - `stop(reason)` trả về `RecorderBody`; gọi lần hai trả `null`.
    - `recording: boolean`.
  - `RecorderBody`:
    - Gốc: `{elapsed, stoppedBy, error, lateBasis: 'deadline', shellCpuPct, probeSelfPct, unreliable, viewsDropped, monitors[], stalls, events}`.
    - Mỗi phần tử `monitors[]`: `{connector, name, refreshHz, scale, frames, skipped, noTiming, cpuMs: {p50, p95, p99, max}, late: {count, pct, sumMs}, vblankGaps: {'1'…'17+'}, worst: [{t, cpuMs, updateMs, prepareMs, paintMs, lateMs, event}]}`.
    - `stalls`: `{'8'…'200', maxMs, totalMs, worst: [{t, ms, event}]}`.
    - `events`: `{overview, workspace, windowCreated, focus, monitors}`.
    - Làm tròn: ms tới 0,1; `t` và `elapsed` (giây, tính từ `start`) tới 0,01; `pct` tới 0,01; `shellCpuPct`/`probeSelfPct` tới 0,1.
    - `event` là `name` của sự kiện gần nhất trong 500 ms trước đó, hoặc `null`.

**Quy tắc mà test bên dưới cố định:**
- CPU time của frame = `after-paint` − `before-update` của cùng slot.
  - Ba pha: update = `prepare-frame` − `before-update`; prepare = `before-paint` − `prepare-frame`; paint = `after-paint` − `before-paint`.
  - `skipped-paint` hoặc `before-update` mới sẽ bỏ mốc đang chờ.
  - Pha nào thiếu mốc thì có độ dài 0; phần thời gian đó tính sang pha sau.
- Trễ hạn: `deadline > 0` và thời điểm `after-paint > deadline`. `deadline ≤ 0` thì đếm vào `noTiming`.
- `late.pct = count / (frames − noTiming) × 100`.
- Khoảng vblank: chỉ tính khi presentation của frame này và frame trước đều > 0. `k = round(Δ / (1e6 / refreshHz))`.
- Độ trễ của timer chặn = `now − lần fire trước − 4000 µs`. Độ trễ ≥ 8 ms được ghi vào bucket, `maxMs`, `totalMs` và top 10.
- `probeSelfPct` = tổng µs bên trong các handler của probe / thời gian ghi × 100.
- `shellCpuPct` = Δticks / ticksPerSec / elapsed × 100.

- [ ] **Step 1: Viết test lỗi** `tests/test-frame-probe-recorder.js`, dùng các fake sau:

```js
import {FrameRecorder, liveHandles, readProcSelfTicks}
    from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/frame-probe/recorder.js';
class Fake {                                    // stage / event source
    #h = new Map(); #n = 0;
    connect(sig, fn) { this.#h.set(++this.#n, [sig, fn]); return this.#n; }
    connect_after(sig, fn) { return this.connect(sig, fn); }
    disconnect(id) { this.#h.delete(id); }
    emit(sig, ...a) { for (const [s, fn] of [...this.#h.values()]) if (s === sig) fn(this, ...a); }
    get size() { return this.#h.size; }
}
function fakeTimers() {
    const live = new Map(); let n = 0;
    return {live, add(ms, fn) { live.set(++n, {ms, fn}); return n; }, remove(id) { live.delete(id); },
        fire(id) { const t = live.get(id); if (t && !t.fn()) live.delete(id); }};
}
const I = 16667;                                // 60 Hz interval, µs
const view = c => ({c, get_refresh_rate: () => 60});
function setup(over = {}) {
    const clock = {t: 1e9}, cpu = {ticks: 0}, stage = new Fake(), overview = new Fake(), timers = fakeTimers(), errors = [];
    const rec = new FrameRecorder({stage, timers, now: () => clock.t, readCpuTicks: () => cpu.ticks,
        describeView: v => ({connector: v.c, name: v.c, refreshHz: 60, scale: 1}),
        events: [{name: 'overview-showing', group: 'overview', target: overview, signal: 'showing'}],
        onError: e => { errors.push(e); }, ...over});
    // one frame: before-update at `start`, phases in µs
    const paint = (v, present, deadline, start, [u, p, d] = [500, 100, 400]) => {
        const f = {get_count: () => 0, get_expected_presentation_time: () => present, get_frame_deadline: () => deadline};
        clock.t = start; stage.emit('before-update', v, f); clock.t += u; stage.emit('prepare-frame', v, f);
        clock.t += p; stage.emit('before-paint', v, f); clock.t += d; stage.emit('after-paint', v, f);
    };
    return {clock, cpu, stage, overview, timers, errors, rec, paint};
}
```

Các test và assertion chính:

| Tên test | Thiết lập | Assertion |
|---|---|---|
| `cpu percentiles, worst phases, late against deadline` | 60 frame 1 ms: presentation `P+i·I`, deadline `present−2000`, bắt đầu ở `present−10000`. Một frame bắt đầu ở `present−10000` với các pha `[9800, 400, 4000]`. | `frames === 61`; `cpuMs.max === 14.2`; `|cpuMs.p50 − 1| ≤ 0.1`; `worst[0]` có `{cpuMs: 14.2, updateMs: 9.8, prepareMs: 0.4, paintMs: 4, lateMs: 6.2}`; `late.count === 1`; `late.sumMs === 6.2` |
| `vblank gaps bucketed by refresh interval` | presentation tại `[0, 1, 2, 4, 7, 17, 34]·I + P` | `vblankGaps` = `{'1': 2, '2': 1, '3': 1, '4': 0, '5-8': 0, '9-16': 1, '17+': 1}` |
| `frame without timing` (RF1) | presentation = 0, deadline = 0 | `noTiming === 1`; `late.count === 0`; tổng `vblankGaps` = 0; mọi giá trị của `cpuMs` và `late` đều `Number.isFinite` |
| `skipped paint drops the pending frame` (RF3) | `before-update` tại t, `skipped-paint` tại t+1000, rồi một frame 1 ms | `skipped === 1`; `frames === 1`; `cpuMs.max === 1` |
| `views appear mid-run, ninth view dropped` (RF2) | vẽ 1 frame trên 9 view khác nhau, view sau cùng xuất hiện sau 3 s | `monitors.length === 8`; `viewsDropped === 1`; không có lỗi |
| `main-loop stalls from the 4 ms timer` | timer duy nhất có `ms === 4`; fire 10 lần mỗi lần +4000 µs; một lần +64000; một lần +13000 | `stalls['50'] === 1`; `stalls['8'] === 1`; `maxMs === 60`; `totalMs === 69`; `worst[0].ms === 60` |
| `nearest event within 500 ms` | `overview.emit('showing')` tại t0; frame 14 ms kết thúc ở t0+300 ms; frame 20 ms kết thúc ở t0+900 ms | `worst[0].event === null` (frame 20 ms); `worst[1].event === 'overview-showing'`; `events.overview === 1` |
| `stop releases everything, second stop is null` | `start({seconds: 60})` | Sau start: `stage.size === 5`, `overview.size === 1`, `timers.live.size === 1`, `liveHandles() > 0`. Sau `stop('user')`: tất cả = 0, `recording === false`, `stoppedBy === 'user'`, `rec.stop('user') === null` |
| `handler error reports once and stops` | `describeView` ném lỗi; `onError` gọi `rec.stop('error')` | `errors.length === 1` kể cả khi còn frame tới sau đó; body có `stoppedBy === 'error'` và `error` chứa thông điệp lỗi; `liveHandles() === 0` |
| `shell cpu from proc ticks` | ticks 0 → 600 trong 60 s | `shellCpuPct === 10`; `elapsed === 60`; `Number.isFinite(probeSelfPct)`; `unreliable === (probeSelfPct > 2)` |
| `default cpu reader parses /proc/self/stat` | — | `Number.isFinite(readProcSelfTicks())` và giá trị ≥ 0 |

- [ ] **Step 2: Chạy test, phải FAIL**
  - Lệnh: `gjs -m tests/run.js tests/test-frame-probe-recorder.js`
  - Kỳ vọng: load error.
- [ ] **Step 3: Viết `FP/recorder.js`** theo Interfaces và các quy tắc ở trên.
  - Chỉ import `gi://GLib` và `./stats.js`.
  - Mỗi slot của view giữ các mốc thời gian trong `Float64Array`, một `Histogram` và một `TopN(10, 7)`.
  - `Map` từ view sang slot là cấu trúc duy nhất tăng kích thước, và chỉ tăng khi gặp view mới.
  - Ring sự kiện là `Float64Array(256)` cho thời điểm cộng `Uint8Array(256)` cho mã sự kiện. Chỉ quét ring khi `claim` trả về ≥ 0.
- [ ] **Step 4: Chạy lại test, phải PASS**
  - Lệnh: như Step 2.
  - Kỳ vọng: `11 passed, 0 failed`.
- [ ] **Step 5: Chạy check-all**
  - Lệnh: `./tools/check-all.sh`
  - Kỳ vọng: `ALL CHECKS PASSED`.
- [ ] **Step 6: Commit** `FP/recorder.js` và test, message `feat(frame-probe): record per-view frame timing and main-loop stalls`.

---

### Task 3: Điều phối request, schema key, dòng tóm tắt (`controller.js`, `format.js`)

**Files:**
- Create: `FP/controller.js`, `FP/format.js`
- Modify: `GCM/schemas/org.gnome.shell.extensions.gnome-customizer-manager.gschema.xml` (thêm 4 key ngay trước `</schema>`), `GCM/schemas/gschemas.compiled`, `docs/settings-map.md` (sinh lại)
- Test: `tests/test-frame-probe-controller.js`

**Interfaces:**
- Consumes:
  - Task 1: `LIMITS`, `parseRequest`, `parseResults`, `pushResult`.
  - Task 2: kiểu `RecorderBody`. Controller không import `recorder.js` mà nhận `makeRecorder` từ ngoài.
- Produces:
  - `BOOT_FLAG = '__alienwareFrameProbeBooted'` (tên property trên `globalThis`).
  - `class FrameProbeController`:
    - Constructor nhận `{settings, makeRecorder, isLocked, notify, timers, nowMs = Date.now, nowIso, shellVersion}`.
    - `settings` có `get_string`, `set_string`, `get_int`, `set_int`, `connectObject`, `disconnectObject`.
    - `makeRecorder(onError)` trả về `{start({seconds}), stop(reason) → RecorderBody|null, recording}`.
    - `notify(title, body)`.
    - `timers`: cùng dạng với Task 2.
    - Có `start()`, `stop()` và getter `phase: 'idle'|'waiting'|'recording'`.
  - Kết quả lưu vào key: `{v: 1, id, note, trigger: 'manual'|'login', startedAt, seconds, shell, ...RecorderBody}`.
    - `startedAt = nowIso()` lấy lúc recorder bắt đầu ghi.
    - Body không có `error` thì lấy `e.message` của lỗi gây dừng.
  - `format.js`: `summaryLine(result): string`.
    - Chỉ một dòng, chọn monitor có `late.pct` cao nhất.
    - Dòng gồm connector, p99, % trễ, số lần chặn ≥ 50 ms.
    - Không ném lỗi khi thiếu field.
    - Câu chữ do builder quyết.

**Hành vi của controller:**

| Sự kiện | Hành động |
|---|---|
| `start()` | Nối `changed::frame-probe-request` qua `settings.connectObject(…, this)`. KHÔNG đọc giá trị đang có. |
| `start()` lần đầu trong tiến trình (`!globalThis[BOOT_FLAG]`) | Đặt cờ. Nếu `frame-probe-next-login > 0`: `set_int(…, 0)`, rồi ghi ngay (không chờ) `clamp(n)` giây với trigger `'login'`. |
| request bị bỏ (`ignore`) | Không làm gì; với `malformed` thì `log()` một dòng. |
| start khi `isLocked()` | Ghi state `{id, phase: 'error', error: 'locked'}`. |
| start khi pha khác `idle` | Bỏ qua. |
| start khi `idle` | Ghi state `{id, phase: 'waiting', endsAt: now + 5000 + s·1000}`. Thêm timer chờ 5000 ms và timer chốt chặn `5000 + s·1000 + 5000` ms. |
| timer chờ fire | `makeRecorder` → `start({seconds})`. Ghi state `{id, phase: 'recording', endsAt}`. Thêm timer kết thúc `s·1000` ms. |
| timer kết thúc hoặc timer chốt chặn fire | `finish('time')`. |
| stop khi `waiting` | Gỡ timer. Ghi state `{id, phase: 'error', error: 'cancelled'}`. Không ghi kết quả. |
| stop khi `recording` | `finish('user')`. |
| `onError(e)` từ recorder | `finish('error', e)`. |
| `finish(reason)` | `recorder.stop(reason)`; ghép thành kết quả; `pushResult(parseResults(…))` rồi `set_string('frame-probe-results', JSON)`; gỡ mọi timer. Ghi state `done`, hoặc `{phase: 'error', error}` khi reason là `'error'`. `notify('Smoothness probe', summaryLine(result))` khi reason khác `'disable'`. |
| `stop()` (disable) khi `recording` | `finish('disable')`, không notify. |
| `stop()` (disable) khi `waiting` | Gỡ timer. Ghi state `{id, phase: 'error', error: 'disabled'}`. |
| `stop()` (mọi pha) | `disconnectObject(this)`. Sau đó không còn timer nào. |

- [ ] **Step 1: Viết test lỗi** `tests/test-frame-probe-controller.js`, dùng các fake sau:

```js
import {FrameProbeController, BOOT_FLAG} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/frame-probe/controller.js';
import {summaryLine} from '../modules/alienware-gnome-customizer-manager@hsx2coder/subsystems/frame-probe/format.js';
function fakeSettings(init = {}) {
    const v = {'frame-probe-request': '', 'frame-probe-state': '', 'frame-probe-results': '[]', 'frame-probe-next-login': 0, ...init};
    const h = [];
    return {v, h, get_string: k => v[k], get_int: k => v[k], set_int(k, x) { v[k] = x; },
        set_string(k, x) { if (v[k] === x) return; v[k] = x; for (const [s, fn] of [...h]) if (s === `changed::${k}`) fn(this, k); },
        connectObject(s, fn, owner) { h.push([s, fn, owner]); },
        disconnectObject(owner) { for (let i = h.length - 1; i >= 0; i--) if (h[i][2] === owner) h.splice(i, 1); }};
}
function fakeRecorders() {
    const made = [];
    return {made, make: onError => { const r = {onError, started: null, recording: false,
        start(o) { this.started = o; this.recording = true; },
        stop(reason) { if (!this.recording) return null; this.recording = false;
            return {stoppedBy: reason, error: null, monitors: [], stalls: {}, events: {}}; }};
    made.push(r); return r; }};
}
// fakeTimers() as in Task 2, plus: byMs(ms) → id of the live timer with that ms
function setup(init) {
    delete globalThis[BOOT_FLAG];
    const s = fakeSettings(init), rec = fakeRecorders(), timers = fakeTimers(), notes = [], env = {now: 1765350000000, locked: false};
    const c = new FrameProbeController({settings: s, makeRecorder: rec.make, timers, isLocked: () => env.locked,
        notify: (t, b) => notes.push([t, b]), nowMs: () => env.now, nowIso: () => 'ISO', shellVersion: '50.6'});
    const req = o => s.set_string('frame-probe-request', JSON.stringify(o));
    const state = () => JSON.parse(s.v['frame-probe-state'] || 'null');
    const results = () => JSON.parse(s.v['frame-probe-results']);
    return {s, rec, timers, notes, env, c, req, state, results};
}
```

Các test và assertion chính (`N` = `env.now`):

| Tên test | Assertion |
|---|---|
| `request waits 5 s, records, saves` | Sau `req({id: N, seconds: 60, note: 'base'})`: state là `{id: N, phase: 'waiting', endsAt: N + 65000}`; có timer 5000 và 70000. Fire 5000: `made[0].started.seconds === 60`, state là `recording`. Fire 60000: `results()[0]` chứa `{v: 1, id: N, note: 'base', trigger: 'manual', startedAt: 'ISO', seconds: 60, shell: '50.6', stoppedBy: 'time'}`; state là `done`; `notes.length === 1`; `timers.live.size === 0`. |
| `stop request saves a partial result` | Đang `recording`, `req({id: N + 1, stop: true})`: `results()[0].stoppedBy === 'user'`; state là `done`; không còn timer. |
| `stop while waiting cancels` | state là `{phase: 'error', error: 'cancelled'}`; `results()` là `[]`; `made.length === 0`; không còn timer. |
| `start while busy is ignored` | Request thứ hai trong `waiting` và trong `recording`: state giữ `id` đầu; cuối cùng `made.length === 1`. |
| `stale request ignored` | `req({id: N − 60000, seconds: 60})`: state vẫn `''`; không có timer. |
| `stored request not replayed on start` | Khởi tạo key request có sẵn `{id: N, seconds: 60}`, rồi `c.start()`: không có timer; state `''`. |
| `request while locked refused` | `env.locked = true`: state là `{phase: 'error', error: 'locked'}`; không có timer. |
| `disable while recording saves partial without notify` | `c.stop()`: `results()[0].stoppedBy === 'disable'`; `notes.length === 0`; không còn timer; `s.h.length === 0`. |
| `disable while waiting` (RF5) | `c.stop()`: `results()` là `[]`; state là `{phase: 'error', error: 'disabled'}`; không còn timer. |
| `next login measured once per shell process` | Khởi tạo next-login = 30, `c.start()`: ghi ngay (không có timer 5000), `started.seconds === 30`, key về 0; fire 30000 cho `trigger: 'login'`. `c.stop()`; đặt lại key = 30; tạo controller mới **không** xoá `BOOT_FLAG`, `start()`: `made.length` vẫn 1, key vẫn 30. Next-login = 5 thì ép lên 10. |
| `recorder error saves an error result` | `made[0].onError(new Error('boom'))`: `results()[0].stoppedBy === 'error'`; `results()[0].error` chứa `'boom'`; state có `phase: 'error'`. |
| `guard timer ends a stuck run` | Đang `recording`, fire timer 70000 (không fire 60000): `results()[0].stoppedBy === 'time'`; không còn timer. |
| `malformed results key is replaced` | Khởi tạo results = `'garbage'`, chạy hết một lần đo: `results().length === 1`. |
| `summary line names the worst monitor` | Hai monitor có `late.pct` 0.2 (`eDP-1`) và 1.5 (`HDMI-1`): dòng chứa `'HDMI-1'` và p99 của nó. `summaryLine({v: 1})` trả về chuỗi không rỗng. |

- [ ] **Step 2: Chạy test, phải FAIL**
  - Lệnh: `gjs -m tests/run.js tests/test-frame-probe-controller.js`
  - Kỳ vọng: load error.
- [ ] **Step 3: Viết `FP/format.js`** (`summaryLine`) **và `FP/controller.js`** theo bảng hành vi ở trên. Timer của controller mặc định dùng `GLib.PRIORITY_DEFAULT`, và luôn được truyền vào từ ngoài.
- [ ] **Step 4: Chạy lại test, phải PASS**
  - Lệnh: như Step 2.
  - Kỳ vọng: `14 passed, 0 failed`.
- [ ] **Step 5: Thêm 4 key vào schema** ngay trước `</schema>` của schema GCM:

```xml
    <key type="s" name="frame-probe-request">
        <default>''</default>
        <summary>Frame probe request, written by prefs</summary>
        <description>JSON {id, seconds, note} starts a measurement; {id, stop: true} ends it. Only a change is acted on.</description>
    </key>
    <key type="s" name="frame-probe-state">
        <default>''</default>
        <summary>Frame probe state, written by the shell</summary>
        <description>JSON {id, phase, endsAt, error}</description>
    </key>
    <key type="s" name="frame-probe-results">
        <default>'[]'</default>
        <summary>Last 5 frame probe results, newest first</summary>
    </key>
    <key type="i" name="frame-probe-next-login">
        <default>0</default>
        <range min="0" max="300"/>
        <summary>Measure this many seconds at the next login (0 = off)</summary>
    </key>
```

- [ ] **Step 6: Biên dịch schema và sinh lại settings map**
  - Lệnh: `glib-compile-schemas --strict modules/alienware-gnome-customizer-manager@hsx2coder/schemas && python3 tools/gen-settings-map.py`
  - Kỳ vọng: không có lỗi. Dòng GCM trong `docs/settings-map.md` đổi từ 45 key thành 49.
- [ ] **Step 7: Chạy check-all**
  - Lệnh: `./tools/check-all.sh`
  - Kỳ vọng: `ALL CHECKS PASSED`.
  - Nếu dead-keys hoặc key-usage báo lỗi, sửa code cho đúng. Chỉ thêm allowlist khi có lý do, và ghi lý do vào commit.
- [ ] **Step 8: Commit** các file trên, message `feat(frame-probe): request/phase controller and schema keys`.

---

### Task 4: Nối vào shell (`subsystem.js`, `GCM/extension.js`) và smoke test trên testbed

**Files:**
- Create: `FP/subsystem.js`
- Modify: `GCM/extension.js`
  - Thêm import cạnh các subsystem khác.
  - Thêm field `#frameProbe = null`.
  - Ở cuối `#startStep1`, thêm một khối `try/catch` tạo và `start()` subsystem, kèm `logError(e, '[GCM] frame probe start failed')`.
  - Trong `disable()`, đặt `['frame probe', this.#frameProbe]` **đầu tiên** trong danh sách stop, để partial result được lưu trước khi phần khác bị gỡ. Sau đó gán `this.#frameProbe = null`.
- Modify: `docs/just-perfection.md`. Đây là tài liệu của GCM. Thêm mục "Gnome Optimize: smoothness probe" gồm 4 key, cách dùng, và giới hạn: không đo lock/unlock, không đo tới lúc ảnh lên màn hình.
- Test (testbed, không commit): `$TB/probe/fp-smoke.js`

**Interfaces:**
- Consumes:
  - Task 2: `FrameRecorder`, `liveHandles`.
  - Task 3: `FrameProbeController`.
- Produces:
  - `class FrameProbeSubsystem`: `constructor(settings)`, `start()`, `stop()`.
  - `describeView(view)` trả về `{connector, name, refreshHz, scale}`.
    - Ghép `view.get_layout()` với `Main.layoutManager.monitors[i]` theo x, y.
    - Từ đó tìm logical monitor có `get_number() === i` qua `global.backend.get_monitor_manager().get_logical_monitors()`, rồi lấy `get_monitors()[0]`.
    - Không ghép được thì `connector` là `"x,y"`.
  - Các nguồn sự kiện truyền cho recorder:

    | name | group | target | signal |
    |---|---|---|---|
    | `overview-showing` | overview | `Main.overview` | `showing` |
    | `overview-hidden` | overview | `Main.overview` | `hidden` |
    | `workspace` | workspace | `global.workspace_manager` | `active-workspace-changed` |
    | `window-created` | windowCreated | `global.display` | `window-created` |
    | `focus` | focus | `global.display` | `notify::focus-window` |
    | `monitors` | monitors | `Main.layoutManager` | `monitors-changed` |

  - Phụ thuộc còn lại:
    - `isLocked = () => Main.sessionMode.isLocked`.
    - `notify = (t, b) => Main.notify(t, b)`.
    - `nowIso = () => GLib.DateTime.new_now_local().format_iso8601()`.
    - `shellVersion = Config.PACKAGE_VERSION`.
    - Timer của controller dùng `GLib.PRIORITY_DEFAULT`, timer của recorder dùng `GLib.PRIORITY_HIGH`.

- [ ] **Step 1: Viết `FP/subsystem.js` và sửa `GCM/extension.js`** như mô tả ở mục Files.
- [ ] **Step 2: Chạy check-all và mọi unit test**
  - Lệnh: `./tools/check-all.sh && gjs -m tests/run.js tests/test-frame-probe-stats.js tests/test-frame-probe-recorder.js tests/test-frame-probe-controller.js`
  - Kỳ vọng: `ALL CHECKS PASSED` và `35 passed, 0 failed`.
- [ ] **Step 3: Viết `$TB/probe/fp-smoke.js`**, gồm các chunk tách bằng `//---`:
  1. Lấy `liveHandles` bằng cách import `recorder.js` theo `file://` + `Main.extensionManager.lookup('alienware-hsx2coder-gnome@hsx2coder.github.com').path` + `/modules/…/frame-probe/recorder.js`. Cách này dùng chung ESM cache với shell.
     - Tạo `Gio.Settings` từ schema source của thư mục `schemas` của GCM, như `shouldSkipStartupOverview` làm.
     - In `liveHandles()`. Ghi request `{id: Date.now(), seconds: 10, note: 'smoke'}`.
  2. Chờ 20 s.
  3. In `state`, `results()[0].monitors.map(m => [m.connector, m.refreshHz, m.frames])`, `stoppedBy`, `liveHandles()`.
- [ ] **Step 4: Chạy smoke test** (ghi mtime dconf thật trước và sau):
  - Lệnh: `cd $TB && SRC=/tmp/claude-1000/s/017278429852/scratchpad/wt-frame-probe PRE=$TB/probe/fp-smoke.js bash ./shield.sh FP1-smoke 1`. Đường dẫn `PRE` phải là tuyệt đối.
  - Kỳ vọng:
    - chunk 1 in `0`;
    - chunk 3 có state `done`, 3 monitor với refresh ≈ 240/60/100, mỗi monitor `frames > 0`, `stoppedBy` là `time`, `liveHandles` là `0`;
    - chu kỳ khoá chạy xong, log của shell testbed trong `$TB/run-FP1-smoke/` không có dòng `[GCM] frame probe`;
    - `LockedHint=no`, mtime dconf thật không đổi.
- [ ] **Step 5: Commit** `FP/subsystem.js`, `GCM/extension.js`, `docs/just-perfection.md`, message `feat(frame-probe): wire the probe into GCM`.

---

### Task 5: Trang Gnome Optimize trong prefs

**Files:**
- Create: `FP/prefs.js`
- Modify:
  - `FP/format.js`: thêm `detailLines`.
  - `GCM/prefs.js`: import `buildFrameProbePage`, rồi `sections.push({id: 'gnome-optimize', title: _('Gnome Optimize'), iconName: <builder chọn>, buildContent: () => buildFrameProbePage(settings)})` sau section `notifications`.
- Test: thêm vào `tests/test-frame-probe-controller.js` (cùng import `format.js`).

**Interfaces:**
- Consumes: Task 1 (`LIMITS`, `parseResults`), Task 3 (`summaryLine`, các key).
- Produces:
  - `buildFrameProbePage(settings): Adw.PreferencesPage`.
  - `detailLines(result): string[]`. Mỗi monitor một dòng (connector, Hz, p50/p95/p99/max, trễ, khoảng vblank 2–4). Thêm một dòng cho main loop (số lần ≥ 16 ms, max), một dòng worst moments, một dòng chi phí probe và CPU shell. Thiếu field thì in `–`, không ném lỗi.

**Giao diện** (spec §5.6):
- Duration: `Adw.ComboRow` với 30/60/120/300 s, mặc định 60. Giá trị này không lưu vào settings.
- Note: `Adw.EntryRow`, tối đa 80 ký tự.
- Nút Start/Stop:
  - Start ghi `frame-probe-request` = `{id: Date.now(), seconds, note}`.
  - Stop ghi `{id: Date.now(), stop: true}`.
  - Trong pha `waiting` hoặc `recording`, nút là Stop.
- Status: một label đọc `frame-probe-state`, chỉ cập nhật trên `changed::frame-probe-state`. Ví dụ "Recording until 10:41:17". Không đếm ngược.
- "Measure once at next login": `Adw.SwitchRow`.
  - Bật thì `set_int('frame-probe-next-login', <duration đang chọn>)`, tắt thì set 0.
  - Trạng thái switch lấy từ key > 0.
- Results:
  - Mỗi kết quả một `Adw.ExpanderRow`. Title là giờ, thời lượng và note; subtitle là `summaryLine`; các dòng con lấy từ `detailLines`.
  - Danh sách được vẽ lại trên `changed::frame-probe-results`.
  - Nút Copy JSON chép toàn bộ chuỗi của key vào `Gdk.Display.get_default().get_clipboard()`.
  - Nút Clear ghi `'[]'`.
- Handler settings được gỡ khi page bị `destroy`.

- [ ] **Step 1: Viết test lỗi** cho `detailLines`:

| Tên test | Assertion |
|---|---|
| `detail lines cover monitors, stalls, probe cost` | Kết quả có 3 monitor: mỗi connector xuất hiện trong đúng một dòng; có dòng chứa `stalls.maxMs`; có dòng chứa `probeSelfPct`. |
| `detail lines tolerate missing fields` (RF4) | `detailLines({v: 1, id: 1})` và `detailLines({v: 1, monitors: [{}]})` không ném lỗi và trả về mảng. |

- [ ] **Step 2: Chạy test, phải FAIL**
  - Lệnh: `gjs -m tests/run.js tests/test-frame-probe-controller.js`
  - Kỳ vọng: 2 test FAIL (`detailLines is not a function`).
- [ ] **Step 3: Viết `detailLines`, `FP/prefs.js`, và sửa `GCM/prefs.js`.** File `FP/prefs.js` import `gettext as _` từ `resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js`, giống các prefs subsystem khác.
- [ ] **Step 4: Chạy test và check-all**
  - Lệnh: `gjs -m tests/run.js tests/test-frame-probe-controller.js && ./tools/check-all.sh`
  - Kỳ vọng: `16 passed, 0 failed` và `ALL CHECKS PASSED`.
- [ ] **Step 5: Kiểm giao diện trên testbed.**
  - Chạy testbed bằng `SRC=<worktree> bash ./shield.sh FP2-prefs 1`, với `PRE` thực hiện các việc sau:
    - ghi 2 kết quả mẫu (một kết quả đầy đủ, một kết quả thiếu field) vào `frame-probe-results`;
    - mở prefs của suite tới section `gnome-optimize`;
    - chụp màn hình bằng Eval (cách `SHOT=1` của shield.sh đang dùng).
  - Kỳ vọng:
    - ảnh khớp phác thảo ở spec §5.6;
    - kết quả thiếu field hiện `–` chứ không làm trống trang;
    - bấm Start (gọi qua Eval trên widget hoặc ghi key) thì state đổi sang `waiting`.
  - Nếu không mở được prefs trong testbed, ghi lại lý do và để người dùng kiểm sau khi re-login.
- [ ] **Step 6: Commit** `FP/prefs.js`, `FP/format.js`, `GCM/prefs.js` và test, message `feat(frame-probe): Gnome Optimize prefs page`.

---

### Task 6: Nghiệm thu trên testbed (AC1–AC7)

**Files:**
- Test (không commit): các file `$TB/probe/fp-ac*.js`.
- Ghi số liệu vào `/home/alienware/.local/share/gnome-shell/extensions/alienware-hsx2coder-gnome@hsx2coder.github.com/.git/claude-wip/frame-probe-acceptance.md`, dạng bảng: AC | lệnh | số đo | đạt/không.

**Interfaces:**
- Consumes: mọi task trước, cùng `liveHandles()` và các key.
- Produces: báo cáo nghiệm thu. Không có code sản phẩm mới, trừ khi một AC bắt được lỗi. Khi đó sửa ở task sở hữu code đó, kèm test, và commit riêng.

Chạy tuần tự, mỗi lần một shell testbed. Ghi mtime dconf thật và `LockedHint` trước và sau mỗi lần chạy. Mọi lần chạy dùng `SRC=<worktree>`, và `PRE`/`POST`/`MID` là đường dẫn tuyệt đối.

- [ ] **Step 1: AC1 + AC2 (`FP3-cost`)**
  - `PRE`:
    - in `liveHandles()`;
    - thêm actor 6×6 chạy animation liên tục (lấy từ `$TB/probe/install.js`);
    - đo 60 s (các chunk chờ ≤ 20 s);
    - in `probeSelfPct`, `shellCpuPct`, `frames` của từng monitor và `liveHandles()`.
  - Kỳ vọng: `liveHandles` = 0 trước và sau. `probeSelfPct < 2`.
  - Nếu ≥ 2: ghi số đo, KHÔNG tự đổi ngưỡng, báo cho người dùng.
- [ ] **Step 2: AC3 (`FP4-stall`)**
  - Trong lúc đo 10 s, chèn `GLib.idle_add(GLib.PRIORITY_DEFAULT, …)` chạy busy-wait 60 ms.
  - Kỳ vọng: `stalls.maxMs` trong khoảng 56–68, `stalls['50'] ≥ 1`.
- [ ] **Step 3: AC4 (`FP5-late`)**
  - Trong lúc đo 10 s, nối `global.stage` `before-paint` và busy-wait 10 ms, chỉ khi `view.get_refresh_rate() < 61` (màn 1920×1200@60).
  - Kỳ vọng: monitor 60 Hz có `late.count / (frames − noTiming) ≥ 0.9`.
  - Đồng thời ghi `vblankGaps` của monitor đó.
  - Nếu tỉ lệ < 0,9, xét theo spec §5.3:
    - Nếu `vblankGaps` cho thấy rớt frame (k ≥ 2 chiếm đa số) mà không bị đếm là trễ, thì `deadline` sai nghĩa. Đổi sang so `after-paint` với `expected_presentation − interval`, đặt `lateBasis: 'presentation'`, thêm test ở Task 2, rồi chạy lại.
    - Nếu frame vẫn kịp vblank (k = 1 chiếm đa số), thì máy không trễ thật. INFERENCE: mutter tăng ước lượng max render time theo tải liên tục. Ghi lại cả hai số và báo cho người dùng; không chỉnh probe cho "đạt".
- [ ] **Step 4: AC5 (`FP6-disable`, 3 chu kỳ)**
  - `PRE`:
    - bọc `FrameProbeSubsystem.prototype.stop` (import `subsystem.js` theo URI của shell) để ghi thời gian vào `globalThis.__fpStopUs`;
    - bắt đầu đo 120 s;
    - chờ 10 s để qua pha chờ.
  - `POST` (sau mỗi chu kỳ):
    - in `results()[0].stoppedBy`, `__fpStopUs`, `liveHandles()`;
    - gọi `System.gc()`, dump heap, đếm số node `FrameRecorder`.
  - Kỳ vọng:
    - chu kỳ 1 có `stoppedBy` là `disable` và `__fpStopUs < 2000`;
    - `liveHandles` là 0 sau mọi chu kỳ;
    - số node `FrameRecorder` không tăng từ chu kỳ 1 tới 3.
  - Nếu `__fpStopUs ≥ 2000`: theo spec §5.5, chuyển việc ghi kết quả sang idle `PRIORITY_LOW`, thêm test ở Task 3, rồi chạy lại.
- [ ] **Step 5: AC5b (`FP7-unlock` rồi `FP8-login`)**
  - `FP7-unlock`: shell khởi động với next-login = 0. `PRE` đặt next-login = 30, rồi một chu kỳ khoá. `POST`: next-login vẫn là 30, số kết quả không đổi.
  - `FP8-login`: khởi động với `SET="/org/gnome/shell/extensions/gnome-customizer-manager/frame-probe-next-login=30"`. `PRE` chờ 35 s qua 2 chunk.
  - Kỳ vọng: có đúng 1 kết quả với `trigger` là `login`; next-login = 0.
- [ ] **Step 6: AC5c (`FP9-stale`)**
  - `PRE`:
    - ghi request có id cũ 60 s, kiểm state không đổi;
    - ghi request hợp lệ 30 s, rồi một request start khác trong pha `recording`, kiểm state giữ id đầu;
    - chờ hết lần đo.
  - Sau một chu kỳ khoá/mở: key request vẫn giữ giá trị cũ, nhưng không có lần đo mới (state và số kết quả không đổi).
- [ ] **Step 7: AC6**
  - Chạy lại các run lỗi cưỡng bức (`ff-pre.js`, `ff-mid.js`, `ff-post.js`) đúng như `.git/claude-wip/lock-unlock-findings.md` §7 mô tả, với probe không đo.
  - Kỳ vọng: kết quả giống các run `run-FF*-forced` trước đây.
- [ ] **Step 8: AC7 và toàn bộ test**
  - Lệnh: `./tools/check-all.sh && gjs -m tests/run.js`
  - Kỳ vọng: `ALL CHECKS PASSED`, và không có test FAIL mới so với `529166b`. Chạy `gjs -m tests/run.js` trên `529166b` trước để có mốc so sánh.
- [ ] **Step 9: Báo cáo cho người dùng**
  - Gửi bảng trong `frame-probe-acceptance.md` cùng bước kiểm trên máy thật (spec §8): sau re-login, đo 60 s với thao tác thường ngày.
  - Nhắc rằng branch `feat/frame-probe` chưa push và chưa merge.
