# GoXunlei

一个以**迅雷官方下载内核**为引擎的本地下载应用，支持 **磁力链接 / BT 种子 / HTTP / FTP / ed2k**。
无窗口后台进程，通过浏览器管理任务。

- 管理界面：<http://127.0.0.1:23456/>
- 引擎：迅雷官方 Linux 客户端（1.0.0.5）自带的 `libxl_thunder_sdk.so` + `ThunderKernel.node`
- 运行方式：无窗口后台进程（`ELECTRON_RUN_AS_NODE` 模式），不依赖官方 GUI，也不会污染官方客户端的任务库

## 环境要求

- Linux x86_64（`runtime/` 内的内核为 64 位 Linux 版本）
- 任意现代浏览器（用于打开管理界面）
- 无需安装 Node.js / Electron / 迅雷客户端

## 安装使用

### Arch Linux（预编译包）

项目未发布到 AUR（AUR 暂停新账户注册），Release 提供预编译包直接安装：

```bash
# gtk2 已从官方仓库移入 AUR，Release 一并提供了预编译包
sudo pacman -U \
  https://github.com/panwaishan/goxunlei/releases/download/v1.0.2/gtk2-2.24.33-5-x86_64.pkg.tar.zst \
  https://github.com/panwaishan/goxunlei/releases/download/v1.0.2/goxunlei-1.0.2-1-x86_64.pkg.tar.zst

goxunlei               # 启动并打开管理界面
```

安装后程序位于 `/opt/goxunlei`，运行数据位于 `~/.local/share/goxunlei/`。

若已用 AUR helper 装过 `gtk2`（`yay -S gtk2`），则只需第二条 `pacman -U`。
也可自行构建：在 `packaging/arch/` 目录执行 `makepkg -si`。

### 从源码运行

```bash
git clone https://github.com/panwaishan/goxunlei.git
cd goxunlei
./start.sh        # 启动并自动打开管理界面
```

停止：`./stop.sh`。首次启动会自动创建 `data/` 目录，默认下载保存路径为 `~/Downloads`，
可在界面右上角「设置」中修改。

### 注册桌面快捷方式（源码方式，可选）

```bash
mkdir -p ~/.local/share/applications
cp gxunlei.desktop ~/.local/share/applications/
update-desktop-database ~/.local/share/applications 2>/dev/null || true
```

开机自启（可选）：

```bash
mkdir -p ~/.config/autostart
cp ~/.local/share/applications/gxunlei.desktop ~/.config/autostart/
```

## 功能

| 功能 | 说明 |
| --- | --- |
| 磁力链接 | 自动获取元数据 → 显示文件列表 → 勾选下载（元数据由迅雷云端解析） |
| BT 种子 | 上传 `.torrent`（支持拖拽），可选择部分文件下载 |
| 拖拽识别 | 把链接（磁力 / ed2k / HTTP / FTP）或 `.torrent` 文件拖到窗口任意位置，自动识别并添加任务 |
| HTTP / FTP 直链 | 多行批量添加 |
| ed2k | 电驴链接 |
| 任务管理 | 暂停 / 继续 / 删除（可同时删除文件）/ 打开保存目录 |
| 残留清理 | 删除任务后自动清理下载目录中的内核残留状态文件（`.<hash>.js` 等）；也可点击顶栏垃圾桶按钮手动清理 |
| 进度与速度 | 实时百分比、进度条、瞬时速度、剩余时间 |
| 设置 | 默认保存目录、下载限速、最大连接数、HTTP/SOCKS5 代理 |
| 持久化 | 任务记录保存在 `data/tasks.json`，重启后自动恢复并续传 |

## 目录结构

```
goxunlei/
├── start.sh / stop.sh     # 启动 / 停止脚本
├── gxunlei.desktop        # 桌面快捷方式模板
├── app/
│   ├── daemon.js          # 守护进程：加载迅雷内核 + 本地 HTTP API
│   └── static/            # 网页界面（单文件，无外部依赖）
├── runtime/               # 迅雷官方下载内核（已移除 GUI 界面，仅保留引擎，免安装）
│   └── syslibs/           # 便携方式补齐的 gtk2 / dbus-glib / cups 运行库（打包安装版使用系统库，不含此目录）
├── data/                  # 运行数据（首次启动自动生成：配置、任务、种子、内核数据库）
├── logs/daemon.log        # 守护进程日志（自动生成）
└── README.md
```

打包安装（预编译包 / `packaging/arch/`）时，程序只读安装在 `/opt/goxunlei`，运行数据写入
`~/.local/share/goxunlei/`（可通过环境变量 `XUNLEI_HOME` 覆盖，`XUNLEI_RUNTIME_DIR` 覆盖内核目录）。

## 配置文件 `data/config.json`

首次启动后生成，也可在界面右上角「设置」里修改：

```json
{
  "port": 23456,                       // 管理界面端口
  "defaultSavePath": "~/Downloads/",  // 默认下载保存目录
  "proxy": {                           // 下载内核使用的代理
    "auto": true,                      // true = 自动读取系统代理
    "type": "http",                    // http | socks5
    "host": "127.0.0.1", "port": 7890,
    "username": "", "password": ""
  },
  "speedLimitKB": 0,                   // 0 = 不限速
  "maxConnections": 0,                 // 0 = 内核默认
  "autoStartOnBoot": true              // 守护进程重启后自动继续未完成任务
}
```

## 工作方式（技术说明）

1. `start.sh` 以 `ELECTRON_RUN_AS_NODE=1` 方式运行迅雷客户端自带的 Electron（即 `runtime/thunder`），
   加载 `app/daemon.js`。这样可以直接调用官方的 `ThunderKernel.node` 原生绑定，使用与迅雷客户端完全相同的下载引擎。
2. 内核初始化后，守护进程在 `127.0.0.1:23456` 提供 REST API，并托管静态网页。
3. 磁链流程与官方客户端一致：`createMagnetTask` 拉取元数据 → `parserBtFileInfo` 解析文件列表 →
   `createBtTask` 建任务 → `startTask` 开始下载。
4. 暂停后继续：迅雷内核对已停止任务不允许直接 `startTask`（返回 9105），
   因此按官方客户端的做法**重建内核任务**后再启动，已下载的分片会由内核根据本地数据与 `.js` 进度文件续传。
5. 自动加载迅雷官方插件服务器（`plugin.xl7.xunlei.com`）下发的 tracker 列表并注入 BT 任务，提高找种成功率。
6. 内核原生日志非常啰嗦，守护进程会在初始化后将其重定向到 `/dev/null`，只保留 `logs/daemon.log` 中的应用日志。

## 常见问题

**Q: BT / 磁力任务一直显示「等待资源」，速度为 0？**
BT 下载依赖对等节点发现，以下情况会导致找不到节点：
- 网络屏蔽 UDP（UDP tracker 与 DHT 均不可用）；
- 无公网 IP 且路由器未开启 UPnP/NAT-PMP，无法接受入站连接；
- 代理仅支持 HTTP，BT 的 UDP 流量无法走代理；
- 资源本身冷门/无种子。

HTTP 直链、以及迅雷云端有缓存的热门资源不受此影响。官方 GUI 客户端在同样网络下也有相同限制。
如果条件允许，可尝试：关闭代理的 TUN 模式、在路由器上做端口映射、或使用支持 UDP 转发（`udp: true`）的代理配置。

**Q: 端口 23456 被占用？**
修改 `data/config.json` 的 `port`，然后 `./stop.sh && ./start.sh`。

**Q: 想看内核日志？**
默认被静音。可删除 `daemon.js` 中 `silenceNative()` 的调用并重启，日志会输出到 `logs/daemon.log`（增长很快，注意磁盘）。

**Q: 官方迅雷 GUI 客户端还在吗？**
已移除（`runtime/` 中只保留下载内核引擎，删除了官方客户端界面）。因此系统里没有可启动的迅雷 GUI，也没有可卸载的迅雷软件包；下载台使用的引擎与官方完全一致，功能不受影响。

**Q: 如何完全卸载？**
预编译包安装：先 `/opt/goxunlei/stop.sh` 停止引擎，再 `sudo pacman -R goxunlei`，
最后删除 `~/.local/share/goxunlei/`。
源码方式：`./stop.sh`，删除本目录及桌面快捷方式文件即可。

---

*本项目仅供个人学习与测试使用，下载内容请遵守当地法律法规与版权规定。*
*`runtime/` 中的内核文件提取自迅雷官方 Linux 客户端，版权归深圳迅雷网络有限公司所有。*