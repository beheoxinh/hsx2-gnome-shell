# System Monitor — Module Documentation

> **Vai trò:** Hiển thị thông tin hệ thống (CPU, RAM, swap, network, disk, GPU, nhiệt độ, quạt) trên top bar.

---

## 1. Tổng quan

Các widget hiển thị số liệu hệ thống theo thời gian thực trên GNOME Shell panel. Hỗ trợ CPU, memory, swap, tốc độ upload/download mạng, disk I/O và mức dùng dung lượng theo mount point, GPU (usage % và VRAM), nhiệt độ và tốc độ quạt từ hwmon.

**Nguồn gốc:** dựa trên `system-monitor@mgalgs.github.com`, đã được viết lại cho GNOME Shell 50.

### 1.1 Tính năng chính

- CPU usage % (tổng và theo từng core) và tần số CPU
- Memory usage + swap
- Network upload/download speed (đọc `/proc/net/dev`)
- Disk I/O (đọc/ghi, `/proc/diskstats`) và mức dùng dung lượng theo mount point (`query_filesystem_info_async`)
- GPU usage % và VRAM (không hiển thị tần số GPU)
- Nhiệt độ (hwmon) và tốc độ quạt (hwmon)
- Refresh interval tùy chỉnh cho từng widget
- Click menu: thông tin chi tiết trong popup
- Theme-aware: thích nghi theo shell theme

**Battery:** chưa được xây dựng. Các key `battery-*` vẫn còn trong schema để giữ tương thích dữ liệu đã lưu, nhưng không có widget nào đọc chúng.

### 1.2 Module integration

- **Class:** `SystemMonitorExtension extends Extension`
- **Schema:** `org.gnome.shell.extensions.system-monitor-next-applet` (129 keys)
- **Schema file:** `modules/alienware-topbar@hsx2coder/schemas/org.gnome.shell.extensions.system-monitor-next-applet.gschema.xml`
- **System libraries:** libgtop (CPU, memory, sysinfo), libnm (NetworkManager client, dùng chung một client cho toàn module)

---

## 2. GSchema Keys

Schema: `org.gnome.shell.extensions.system-monitor-next-applet` (129 keys)

Schema cũ `org.gnome.shell.extensions.system-monitor` không còn được dùng cho cấu hình hiện tại; chỉ `migration.js` đọc nó để chuyển dữ liệu sang schema mới.

### 2.1 CPU

| Key | Type | Default | Mô tả |
|-----|------|---------|-------|
| `cpu-show-menu` | b | true | Show CPU in panel |
| `cpu-show-text` | b | true | Show text label |
| `cpu-style` | i | 0 | Display style (0=percentage, 1=bar, 2=graph) |
| `cpu-refresh-time` | i | 1500 | Refresh interval (ms) |
| `cpu-individual-cores` | b | false | Hiển thị một graph cho mỗi core |

### 2.2 Memory

| Key | Type | Default | Mô tả |
|-----|------|---------|-------|
| `memory-show-menu` | b | true | Show memory widget |
| `memory-show-text` | b | true | Show text label |
| `memory-style` | i | 0 | Display style |

### 2.3 Network

| Key | Type | Default | Mô tả |
|-----|------|---------|-------|
| `net-show-menu` | b | true | Show network widget |
| `net-show-text` | b | true | Show speed text |
| `net-style` | i | 0 | 0=upload+download, 1=combined |
| `net-refresh-time` | i | 1000 | Refresh interval (ms) |

### 2.4 Disk

| Key | Type | Default | Mô tả |
|-----|------|---------|-------|
| `disk-display` | b | false | Hiển thị widget disk trên panel |
| `disk-show-menu` | b | true | Show disk widget |
| `disk-show-text` | b | true | Show text |
| `disk-style` | i | 0 | Display style |

### 2.5 Frequency

| Key | Type | Default | Mô tả |
|-----|------|---------|-------|
| `freq-display` | b | false | Hiển thị widget tần số trên panel |
| `freq-refresh-time` | i | 1500 | Refresh interval (ms) |
| `freq-display-mode` | enum | 'max' | max = tần số cao nhất trong các core; average = trung bình các core |

### 2.6 Battery (chưa xây dựng)

| Key | Type | Default | Mô tả |
|-----|------|---------|-------|
| `battery-show-menu` | b | false | Không có tác dụng: widget battery chưa được build |
| `battery-time` | b | false | Không có tác dụng: widget battery chưa được build |

---

## 3. Luồng nghiệp vụ

### 3.1 Data collection

```
enable()
  → this.getSettings()
  → Tạo CpuFreqSampler (dùng chung cho freq widget và CPU menu)
  → Create widgets theo thứ tự đã lưu
  → Start refresh timers
  → Each tick:
       CPU: GTop.glibtop_get_cpu() (delta giữa hai lần đọc)
       Memory: GTop.glibtop_get_mem()
       Network: /proc/net/dev
       Disk I/O: /proc/diskstats
       Disk usage: query_filesystem_info_async (theo mount point)
       GPU: nvidia-smi / sysfs amdgpu / glxinfo (xem mục 5)
       Thermal, Fan: hwmon sysfs
  → Update panel text/graph
  → on 'changed' signal → update config
```

Mỗi lần đọc sysfs/proc là bất đồng bộ và có cờ "đang đọc" riêng cho từng widget, nên một lần đọc chậm không xếp hàng thêm lần đọc mới.

### 3.2 Click menu

```
User clicks widget
  → PopupMenu with detailed breakdown
  → CPU: usage per core, frequency
  → Memory: used, free, swap
  → Network: interface stats
  → Disk: per-mount usage
  → Thermal/Fan: sensor readings (các menu sensor được chọn)
```

---

## 4. Cấu hình mặc định

- CPU/Memory/Network: enabled (show-menu)
- Disk và Frequency: hiển thị trên panel mặc định tắt (`disk-display`, `freq-display` = false)
- Refresh rate: CPU 1500ms, Network 1000ms, Frequency 1500ms
- Style: percentage (CPU), text+bar (memory), speed (network)
- GPU/fan: disabled
- Battery: không có widget

---

## 5. Lưu ý kỹ thuật

- **Dependencies:** `gir1.2-gtop-2.0`, `gir1.2-nm-1.0`, `gir1.2-gtk-3.0`
- **GPU monitoring:** Backend được chọn theo thứ tự nvidia-smi, sysfs amdgpu, glxinfo. Khi một backend hoạt động, các lần refresh sau chỉ chạy đúng backend đó. Nếu backend lỗi, module sẽ thử lại sau 60 giây. Chỉ có usage % và VRAM; không có tần số GPU.
- **Hwmon:** Các chip trùng tên được đánh thêm hậu tố ` #2`, ` #3`, ... để key đã lưu trong settings không bị ghi đè. Danh sách được sắp theo thứ tự tự nhiên, không phụ thuộc thứ tự readdir.
- **Graph rendering:** Dùng Cairo để vẽ live graphs trong panel
- **Restart:** Đổi cấu hình trong `restartKeys` sẽ khởi tạo lại applet ở idle, và các lần đổi liên tiếp được gộp thành một lần khởi tạo.

---

## 6. References

- Dconf path: `/org/gnome/shell/extensions/system-monitor-next-applet/`
- Source: https://github.com/mgalgs/gnome-shell-system-monitor-next-applet
