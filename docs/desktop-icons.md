# Desktop Icons NG (DING) — Module Documentation

> **Vai trò:** Hiển thị icon files/folders/apps trên desktop GNOME, thay thế hoàn toàn Desktop Icons mặc định.

---

## 1. Tổng quan

Cung cấp desktop icons với các tính năng: drag & drop, right-click menu, auto-arrange, file operations (copy/paste/rename/delete), external drives, trash, home folder shortcuts, thumbnails, và integration với Nautilus.

**Kế thừa từ:** `ding@rastersoft.com` (Desktop Icons NG)

### 1.1 Tính năng chính

- Desktop icons cho files, folders, applications, external drives
- Auto-arrange theo nhiều tiêu chí: name, modified time, kind, size
- Drag & drop reorder (khi tắt auto-arrange)
- Right-click menu và phím tắt theo Nautilus: move/copy to, create link, paste into folder, scripts, set as background... (mục 3.7)
- Emblem trạng thái git trên file và folder (mục 3.8)
- File operations: rename, delete, copy, move, trash
- File đang bị cắt (Ctrl+X) hiện hình cây kéo như Nautilus, dù cắt ở desktop hay ở Nautilus (mục 3.5)
- Dòng chú thích dưới tên giống icon view của Nautilus: số item của folder, dung lượng file, thời gian sửa... (mục 3.6)
- External drives: mount/unmount icons
- Trash: show trash icon + count
- Home: show home directory icon
- Thumbnails: generate previews for images, videos, documents
- Nemo integration: dùng Nemo file operations thay vì GNOME (optional)

### 1.2 Module integration

- **Class:** `DING extends Extension`
- **Process model:** extension.js trong GNOME Shell process + app/ding.js process cho file ops
- **DBus communication:** Giữa shell process và file ops process qua DBus

---

## 2. GSchema Keys

Schema: `org.gnome.shell.extensions.ding` (58 keys)

### 2.1 Display

| Key | Type | Default | Mô tả |
|-----|------|---------|-------|
| `icon-size` | s | 'small' | Icon size: tiny(36), small(48), standard(64), large(96) |
| `show-home` | b | false | Show home folder icon |
| `show-trash` | b | false | Show trash icon |
| `show-volumes` | b | false | Show mounted volumes |
| `show-network-volumes` | b | false | Show network volumes |
| `show-drop-place` | b | true | Show drop placeholder |
| `desktop-search` | b | true | Ctrl+F và gõ chữ trên desktop mở hộp "Find Files on Desktop"; tắt = cả hai không làm gì |
| `show-link-emblem` | b | true | Show link emblem on symlinks |
| `show-captions` | b | true | Hiện dưới tên các dòng chú thích đã chọn cho icon view của Nautilus (mục 3.6) |
| `hide-caption-dates` | b | false | Bỏ các dòng ngày giờ khỏi chú thích, chỉ trên desktop (mục 3.6) |
| `dark-text-in-labels` | b | false | Use dark text labels (for light wallpaper) |

### 2.2 Arrangement

| Key | Type | Default | Mô tả |
|-----|------|---------|-------|
| `keep-arranged` | b | false | Enable auto-arrange |
| `arrangeorder` | s | 'MODIFIEDTIME' | Sort: NAME, MODIFIEDTIME, KIND, SIZE, DESCENDINGNAME |
| `sort-special-folders` | b | false | Sort special folders first |
| `start-corner` | s | 'top-left' | Arrange start corner |
| `keep-stacked` | b | false | Keep icons stacked (for external drives) |

### 2.3 Integration

| Key | Type | Default | Mô tả |
|-----|------|---------|-------|
| `open-with-enabled` | b | true | Show "Open with..." context menu |
| `open-with-label` | s | 'IDE' | Custom label for open-with |
| `open-with-command` | s | 'antigravity' | Custom command for open-with |
| `terminal-command` | s | 'ptyxis' | Default terminal emulator |
| `use-native-progress` | b | false | Show native progress dialogs |
| `use-nemo` | b | false | Use Nemo for file operations |
| `check-x11wayland` | b | true | Check for X11/Wayland compatibility |

### 2.4 Nautilus Context (dùng chung desktop + Nautilus)

Mỗi key bật/tắt một mục ở **cả hai nơi cùng lúc**: menu desktop (`app/fileItemMenu.js`) và plugin Nautilus (`nautilus/*.py`) đều đọc trực tiếp cùng một key, nên đổi xong có hiệu lực ngay, không cần restart Nautilus.

| Key | Type | Default | Mô tả |
|-----|------|---------|-------|
| `nautilus-integration` | b | true | Cài/gỡ snapshot plugin vào `~/.local/share/nautilus-python/extensions` |
| `context-copy-content` | b | true | "Copy file content" (1 file, tối đa 50 MB) |
| `context-copy-path` | b | true | "Copy file path" / "Copy folder path" |
| `context-duplicate` | b | true | "Duplicate ..." → `name (Duplicate N).ext`, chạy `cp -a --reflink=auto` |
| `open-with-enabled` | b | true | "Open with {open-with-label}" chạy `open-with-command` (parse kiểu shell) |
| `context-git-ui` | b | true | "Open with {git-ui-label}": 1 item nằm trong repo git, hoặc menu vùng trống của thư mục (Nautilus) / desktop nằm trong repo |
| `git-ui-label` | s | 'Hsx2Git' | Tên trong "Open with {label}"; rỗng → `Hsx2Git` |
| `git-ui-command` | s | 'hsx2devtools --git' | Lệnh của mục Git UI (parse kiểu shell); root của repo được nối vào cuối |
| `context-git-emblems` | b | true | Emblem trạng thái git trên desktop và trong Nautilus (mục 3.8) |

### 2.5 Stacking

| Key | Type | Default | Mô tả |
|-----|------|---------|-------|
| `unstackedtypes` | as | ['text/x-ms-regedit', ...] | MIME types that should NOT be stacked |

### 2.6 Background Manager & Context Menu Toggle

| Key | Type | Default | Mô tả |
|-----|------|---------|-------|
| `background-enabled` | b | false | Bật/tắt Custom Background Manager (tắt sẽ trả lại hình nền gốc GNOME) |
| `background-folder` | s | `''` | Thư mục ảnh mặc định (hỗ trợ `~/`) |
| `background-include-subfolders` | b | false | Quét đệ quy thư mục con (tối đa 4 cấp, 5000 ảnh) |
| `background-multi-monitor` | b | false | Mỗi màn hình hiển thị 1 hình nền riêng |
| `background-per-monitor-folders` | b | false | Dùng thư mục riêng theo connector từng màn hình |
| `background-monitor-folders` | s | `'{}'` | JSON map `{ "<connector>": "<folderPath>" }` |
| `background-auto-change` | b | true | Tự động chuyển ảnh theo chu kỳ |
| `background-paused` | b | false | Tạm dừng chuyển tự động (`Next background` vẫn hoạt động) |
| `background-interval-seconds` | i | 300 | Chu kỳ đổi ảnh (10–86400 giây) |
| `background-order` | s | `'shuffle'` | `shuffle`, `name-asc`, `name-desc`, `mtime-desc` |
| `background-style` | s | `'zoom'` | `zoom`, `scaled`, `stretched`, `centered`, `wallpaper` |
| `background-pause-fullscreen` | b | true | Hoãn chuyển ảnh tự động khi đang có cửa sổ fullscreen |
| `background-change-on-startup` | b | false | Đổi ảnh mới khi đăng nhập thay vì khôi phục ảnh gần nhất |
| `background-next-scope` | s | `'current-monitor'` | Phạm vi `Next background` khi Multi-Monitor bật (`current-monitor` / `all-monitors`) |
| `context-next-background` | b | true | Hiện/ẩn mục `Next background` trong menu chuột phải desktop |

---

## 3. Luồng nghiệp vụ

### 3.1 Desktop rendering

```
enable()
  → GnomeShellOverride: override layoutManager để resize desktop
  → EmulateX11: mock X11 _NET_WINDOW_TYPE_DESKTOP
  → innerEnable():
       → spawn DING process (app/ding.js) via GLib.spawn
       → DBus connection between shell & process
       → process renders desktop icons
       → desktop icons respond to file system changes (inotify)
```

### 3.2 User interaction

```
User right-click on desktop
  → context menu: New Folder, Terminal, Paste, Arrange
  → action sent to DING process via DBus
  → process thực hiện file operations
  → icons update on screen
```

---

### 3.3 Nautilus Context sync

```
prefs › Nautilus Context › "Install into Nautilus" (nautilus-integration)
  → nautilusSync.reconcile()
       on  → install(): render nautilus/<plugin>.py + _common.py (điền schema dir)
              → ghi atomic vào ~/.local/share/nautilus-python/extensions/
              → file trùng tên không có marker (plugin cũ của user) và
                open_with_antigravity.py → chuyển sang extensions-backup/
       off → uninstall(): chỉ xoá file có marker "alienware-nautilus-context"
  → nút "Restart Nautilus" (nautilus -q): Nautilus chỉ load plugin lúc khởi động
extension.js innerEnable() → 5 giây sau: nautilusSync.syncIfEnabled()
  nautilus-integration = true → install() lại để đẩy snapshot mới (sau khi cập nhật extension)
  nautilus-integration = false → không làm gì (không bao giờ tự gỡ)
  Glass popups đang bật → riêng plugin chỉ đổi giao diện (menu_glass.py) được cài/cập nhật
  cả khi module Desktop tắt (syncStyle)
```

Quy tắc giống nhau ở desktop và Nautilus (kiểm bằng `bash tests/e2e/run-all.sh [--window]`, xem `tests/e2e/README.md`):

- "Open with …" ẩn khi `open-with-command` rỗng hoặc không parse được (`GLib.shell_parse_argv`); label rỗng → `IDE`; mỗi item chạy một lần với cwd là thư mục chứa nó.
- "Open with {git-ui-label}" (mặc định "Open with Hsx2Git"; label rỗng → `Hsx2Git`, label do `gitUiLabel()` dựng, menu vùng trống của desktop cập nhật mỗi lần mở) dùng đúng luật của `hsx2devtools --git <path>` (`git_launch.rs`): resolve symlink, rồi đi ngược lên tìm thư mục có `.git` (thư mục, hoặc file `.git` của linked worktree/submodule). Chỉ hiện khi chọn đúng 1 item nằm trong repo, `context-git-ui` bật, và chương trình của `git-ui-command` có trong `PATH`. Chạy `<git-ui-command> <repo root>` với cwd là repo root. Desktop: `findGitRoot` trong `app/gitPaths.js`, `gitUiTarget` trong `app/desktopIconsUtil.js` (menu icon + menu vùng trống); Nautilus: `nautilus/git_ui.py` (`get_file_items` + `get_background_items`). Desktop bỏ `WAYLAND_SOCKET` của DING khỏi env của process con.
- Duplicate chọn nhiều item: tên đã "hứa" cho item trước được giữ lại, nên `a.txt` + `a (Duplicate).txt` ra `(Duplicate 2)` và `(Duplicate 3)`, không ghi đè nhau. Symlink tới folder được coi là folder.
- Backup trùng giây không ghi đè nhau (thêm hậu tố `-N`).

Ràng buộc của nautilus-python (đã gặp khi debug):

- Không dùng thread Python trong plugin: thread không chạy ổn định, và lock dùng chung với UI có thể làm Nautilus treo. Clipboard đưa dữ liệu qua stdin của `wl-copy`/`xclip` (`Popen`, không chờ). Git emblems refresh nền bằng `Gio.Subprocess.communicate_async` trên main loop.
- `Nautilus.FileInfo.lookup_for_uri`/`create_for_uri` gọi một function pointer mà Nautilus chỉ gán khi class `NautilusFile` đã tồn tại; gọi sớm hơn là **segfault**. Plugin chỉ gọi sau khi `update_file_info` đã nhận một `Nautilus.FileInfo` thật.
- Tắt `context-git-emblems` vẫn ghi nhớ URI (không chạy git, không monitor), nên bật lại hiện emblem ngay, không cần F5.

- Thiếu `nautilus-python` (không tìm thấy `libnautilus-python.so`): tab hiện cảnh báo kèm lệnh cài theo distro.
- Plugin bị mồ côi (extension bị gỡ, không đọc được schema): mọi mục tự ẩn.
- Muốn thêm plugin: thêm file vào `nautilus/`, khai báo trong `PLUGINS` (`nautilusSync.js`), thêm key vào schema, tăng `SNAPSHOT_VERSION`. Plugin chỉ đổi giao diện thì đánh `style: true` (không có mục menu, không có key).

Menu chuột phải trong suốt (khi bật Glass popups, dùng chung `glass-desktop-opacity` / `glass-desktop-blur` với desktop):

- Desktop: process DING tự làm trong suốt (`app/menuGlass.js`). Nautilus: plugin `nautilus/menu_glass.py`. Lớp mờ do Shell chèn (`glass/desktopMenu.js`) vì chỉ compositor mờ được thứ nằm sau cửa sổ.
- Shell nhận ra menu của Nautilus bằng viền bóng 23 px ở cả bốn cạnh (`MARGIN` trong plugin = `FILES_MARGIN` trong Shell). Không dùng được `margin`: GTK 4 tính nó vào khung popup.
- Chỉ menu chuột phải. Menu trên thanh tiêu đề và popover đổi tên có mũi nhọn, GTK 4 chừa chỗ cho mũi trong khung popup nên lớp mờ sẽ lộ ra một dải.
- Màu đọc từ node `color {…}` của `render_background`: node đó đi kèm cả `box-shadow` của theme, bóng cũng có màu.

### 3.4 Background Manager (`background/`)

- **Native Shell Integration (`background/controller.js`)**: Hook `BackgroundSource.prototype.getBackground` một cách idempotent để các màn hình dùng `ManagedBackground extends Meta.Background` — giữ nguyên crossfade GPU 1000 ms, đồng bộ Desktop / Overview / Workspace Swipe / Lock Screen, không ghi file tạm, không ghi đè `org.gnome.desktop.background`, và không gọi `BackgroundCache.monitorFile()` nên triệt tiêu rò rỉ inotify watch.
- **Async Catalog & Playlist (`background/scanner.js`, `background/playlist.js`)**: Quét thư mục bất đồng bộ theo batch (chống vòng lặp symlink qua `unix::device` + `unix::inode`), theo dõi folder qua `Gio.FileMonitor` đã deduplicate & giới hạn watch, và phân phối ảnh theo shuffle bag không lặp lại / khác nhau giữa các màn hình.
- **Idle & Lock Safety**: Dùng 1 timer one-shot duy nhất; tự động bỏ qua công việc khi khóa màn hình, `ScreenShield.active`, màn hình tắt DPMS (`PowerSaveMode !== 0`), 0 monitor, tạm dừng, hoặc đang chạy app fullscreen. Khi khóa màn hình (`disable({locked: true})`), trạng thái playlist được park với grace timeout 15 giây để mở khóa không nháy màn và không giải mã lại ảnh.
- **Context Menu (`app/desktopManager.js`)**: Mục `Next background` đọc trạng thái D-Bus stateful `backgroundStatus` trong bộ nhớ (O(1), không chặn menu) và kích hoạt action `nextBackground(monitorIndex)` trên `com.rastersoft.dingextension`.

### 3.5 File đang bị cắt

```
clipboard đổi chủ (cắt / copy / dán xong)
  → extension.js `_publishCutFiles()`: đọc clipboard, giữ các file nằm ngay trong thư mục Desktop
  → action D-Bus có state `cutFiles` (`as`)
  → app/desktopManager.js `_setCutFiles()` → `desktopIconItem.setCut()`
```

- **Clipboard quyết định, không phải phím bấm**: cắt ở Nautilus cũng hiện, copy thứ khác hoặc dán xong thì icon trở lại bình thường. Việc này nằm ở phía shell vì helper (GTK trên Wayland) không thấy clipboard khi cửa sổ khác đang có focus.
- Action chỉ phát tín hiệu khi danh sách thật sự đổi. State sống qua lock/unlock và lần khởi động lại của helper; `enable()` đọc lại clipboard một lần vì lúc khóa không ai theo dõi nó.
- `setCut()` chỉ gắn/gỡ một handler `draw` trên ảnh icon (`app/cutIcon.js` vẽ khung đứt nét và cây kéo): không tải lại ảnh, không layout lại.
- Ctrl+X/Ctrl+C khi không chọn gì giữ nguyên clipboard. Home, Trash, ổ đĩa và stack marker không cắt được.
- Dán một lệnh cắt vào đúng chỗ cũ không hỏi "Replace?": không có gì bị ghi đè.

### 3.6 Chú thích dưới tên icon

```
setting của Nautilus / clock-format / font / show-captions / hide-caption-dates đổi
  → app/captions.js: chọn dòng nào hiện, đo chữ → cỡ ô của grid
  → app/desktopManager.js `_relayoutIcons()` + `_updateCaptions()`
nội dung folder đổi
  → app/folderCounter.js (Gio.FileMonitor, đếm bất đồng bộ) → `updateCaptions()` của đúng icon đó
```

- **Nội dung theo setting của Nautilus**: `org.gnome.nautilus.icon-view captions` (tối đa 3 dòng), `date-time-format`, `show-directory-item-counts`, `show-hidden` của GTK và `clock-format`. Đổi ở Nautilus thì desktop đổi theo ngay. Ngoại lệ duy nhất là `hide-caption-dates` (mặc định tắt): bật lên thì desktop bỏ `date_modified`, `date_accessed`, `date_created`, `recency`, Nautilus không đổi. Chữ (`app/captionText.js`) dùng bản dịch của Nautilus; ngày và số theo `LC_TIME`, `LC_NUMERIC`.
- **Cỡ ô theo Nautilus**: rộng = chữ (cỡ icon + 36, hoặc từ dài nhất của ngày) + viền, tức bước cột khoảng cỡ icon + 54. Ngày tự xuống dòng như Nautilus: 2 dòng ở icon nhỏ, 1 dòng khi icon đủ lớn. Cao nhất bằng icon + tên 2 dòng + các dòng chú thích (Nautilus cho tên tới 3 dòng, desktop chỉ 2).
- **Hàng cao theo tên dài nhất, như Nautilus** (`app/rowLayout.js`, `DesktopGrid.layoutRows()`): mỗi hàng ngang (chung cho mọi cột) cao bằng icon cao nhất trong hàng, hàng trống cao bằng hàng tên 1 dòng. Phần chừa cho chú thích là số dòng đã chọn, không phụ thuộc chữ cụ thể. Desktop không cuộn được nên cột chỉ sâu đến mức mọi hàng còn nằm trong màn hình: icon nằm quá sâu được đưa lên ô trống thấp nhất của cột đó, hoặc sang ô trống kế tiếp; vị trí đã lưu của nó không bị ghi đè. Số icon tối đa vẫn tính theo ô cao nhất, nên lúc nào cũng đủ chỗ.
- Tên tối đa 2 dòng, có hay không có chú thích. Không có chú thích thì dùng ô nhỏ; chú thích dài hơn chỗ đã chừa thì bị cắt bằng "…". Tên bị cắt ở giữa để còn phần đuôi file; tên đầy đủ nằm ở tooltip. Nautilus ở cỡ 48 px chỉ hiện 1 dòng chú thích, desktop hiện đủ các dòng đã chọn.
- **Hai layout độc lập**: vị trí khi có chú thích nằm ở `metadata::ding-compact-caption-position` (vị trí lưu từ ô rộng trước đây, `metadata::ding-caption-position`, được đổi sang ô mới theo đúng cột và hàng), vị trí thường vẫn ở `metadata::nautilus-icon-position`. Vị trí có chú thích ghi là `x,y,cột,hàng` (cột, hàng âm = đếm từ mép phải hoặc đáy theo `start-corner`): hàng cao thấp khác nhau nên pixel không đủ, đổi tên file hay ẩn ngày giờ thì icon vẫn ở đúng cột và hàng. Vị trí cũ chỉ có `x,y` được đổi sang ô theo cỡ ô đủ chú thích. Lần đầu bật, `app/orderedPlacement.js` xếp icon sang ô mới theo đúng thứ tự cột cũ; tắt đi thì mọi icon về chỗ cũ. Vị trí mới chỉ được lưu sau 5 giây, vì lúc login kích thước desktop còn đổi khi panel hiện ra.
- **Không đủ ô** (nhiều icon hơn số ô lớn, tính theo từng màn hình): chú thích tự ẩn và grid dùng lại ô nhỏ; có chỗ trống thì chú thích hiện lại.
- **Đếm folder**: gộp các thay đổi trong 300 ms, và nghỉ ít nhất 10 lần thời gian của lần đếm trước, nên folder thay đổi liên tục không chiếm CPU. Không đọc autofs; ổ mạng chỉ đếm khi Nautilus đặt `always`. Folder không đọc được thì dòng số item để trống.
- GTK3 trả kích thước 0 cho widget đang ẩn và giữ font của lần đo trước: `_measure()` phải dùng label `visible`, mỗi kiểu chữ một label.

### 3.7 Menu chuột phải và phím tắt so với Nautilus

Menu icon (`app/fileItemMenu.js`) và menu vùng trống (`app/desktopManager.js`):

Menu vùng trống không có Select All, Desktop Properties, Open Desktop With…; Ctrl+A chọn hết và Ctrl+I mở properties của Desktop vẫn dùng được.

| Mục | Điều kiện | Ghi chú |
|-----|-----------|---------|
| Move to… / Copy to… | không chọn file đặc biệt | hộp chọn folder, rồi chạy như dán |
| Paste Into Folder | đúng 1 folder | mờ khi clipboard không có file |
| Create Link, Paste as Link | `org.gnome.nautilus.preferences show-create-link` | tên như Nautilus: giữ tên gốc nếu còn trống, rồi `Link to a.txt`, `Link to a.txt (2)` |
| Scripts | có script | chạy trong folder Desktop, tham số là tên tương đối, đủ biến `NAUTILUS_SCRIPT_*`; có "Open Scripts Folder" |
| Set as Background… | đúng 1 file ảnh, có libportal | qua portal `Wallpaper`, có hộp xem trước |
| Run as a program | file chạy được | mở trong terminal (`terminal-command`), cwd là folder chứa file |

- Copy vào chính folder chứa nguồn ra `a (Copy).txt`, `a (Copy 2).txt` (`app/newNames.js`), không hỏi ghi đè.
- "Copy file content" chỉ hiện với file thường (pipe, socket sẽ làm treo lệnh đọc).
- Ptyxis chỉ có một instance: phải gọi `--new-window`, không thì không có cửa sổ mới.

Phím (theo cửa sổ phím tắt của Nautilus): Ctrl+M dán link, Ctrl+Shift+M link tới mục đang chọn, Ctrl+. terminal ở folder đang chọn hoặc Desktop, Ctrl+I / Alt+Return properties, Ctrl+O mở các mục đang chọn, Ctrl+Shift+I đảo chọn, Ctrl+R / F5 refresh.

**New Folder hỏi tên trước, như Nautilus** (`app/newFolderDialog.js`, luật đặt tên ở `app/newFolderRules.js`): menu vùng trống, Ctrl+Shift+N và "New Folder with N items" đều mở hộp "Folder Name"; bấm Create (hoặc Enter) mới tạo folder, Escape hay đóng hộp thì không tạo gì. Tên được cắt khoảng trắng hai đầu; rỗng, `.`, `..`, có `/`, dài quá 255 byte hoặc đã tồn tại thì không tạo được; tên bắt đầu bằng `.` chỉ cảnh báo. Folder mới nằm ở chỗ đã mở menu và là mục duy nhất được chọn. Với "New Folder with N items", tên được điền sẵn phần đầu chung (từ 4 ký tự), file chỉ được chuyển sau khi bấm Create. "Extract Here" vẫn tạo folder ngay, không hỏi.

Kiểm bằng `bash tests/e2e/desktop-menu.sh` (chạy trong HOME, XDG_RUNTIME_DIR và Xvfb riêng).

### 3.8 Emblem trạng thái git trên desktop

```
danh sách icon đổi / đổi key context-git-emblems
  → app/desktopManager.js `_followGit()` → app/gitStatus.js `GitStatus.sync()`
  → `git status` chạy nền, mỗi lần một repo
  → `_showGitStates()` → `desktopIconItem.setGitState()` → app/gitEmblems.js vẽ lên icon
```

- Cùng luật và cùng emblem với `nautilus/git_status_emblems.py`: **sửa một bên thì sửa cả bên kia**. Folder hiện trạng thái cao nhất bên trong: conflict > modified > staged > untracked > clean. File bị ignore không có emblem.
- **An toàn**: repo có thể khai báo chương trình mà `git status` sẽ chạy (`core.fsmonitor`, `filter.*`). `safeConfig()` tắt các khai báo của repo, giữ filter của user (global/system).
- **Theo dõi**: tối đa 500 folder mỗi repo, 4000 tổng cộng (mỗi folder tốn một inotify watch). Thay đổi sâu hơn hiện ra ở lần git tự đổi index kế tiếp, hoặc khi bấm F5.
- **Tải**: gộp thay đổi trong 300 ms, nghỉ ít nhất 10 lần thời gian của lần đọc trước, quá 30 giây thì dừng git. Không đọc autofs và ổ mạng.
- Kiểm bằng `tests/test-git-status.js` và `tests/git-status.py`.

---

## 4. Cấu hình mặc định

- Icon size: small (48px)
- Auto-arrange: disabled
- Home icon: hidden
- Trash icon: hidden
- Volumes: hidden
- Open with: enabled
- Terminal: ptyxis
- Start corner: top-left

---

## 5. Lưu ý kỹ thuật

- **Hardcoded schema:** `enums.js` line 109: `SCHEMA = 'org.gnome.shell.extensions.ding'` — hardcoded
- **Dual process:** extension.js lightweight, heavy lifting qua DING subprocess
- **X11/Wayland:** Cần emulate X11 desktop window type trên Wayland
- **Dependencies:** Cần `nautilus` hoặc `nemo` cho file operations

---

## 6. References

- Dconf path: `/org/gnome/shell/extensions/ding/`
- Source: https://gitlab.com/rastersoft/desktop-icons-ng
