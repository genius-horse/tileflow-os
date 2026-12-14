# 云服务器登录、开发与发布交接说明

本文记录 2026-12-13 的课程演示部署，供接手维护的同学使用。**当前使用的是项目成员自行提供的服务器 `159.75.3.176`**，服务器及其登录权限由提供者管理。GitHub 仓库用于协作开发，推送代码不会自动更新线上服务。

## 访问网页与登录服务器

网页：[https://159.75.3.176/](https://159.75.3.176/)。电脑、手机以及老师自己的设备均可访问；HTTP 会跳转到 HTTPS。

网页采用课程演示模式，首页有 Alice、Bob、管理员三个选项，直接点选，无需密码。Alice、Bob 查看自己的图像任务，管理员查看全部任务和实验台。同一浏览器的两个普通标签页可以分别选择不同账户；切换或退出只影响当前标签页。网页账户与 Linux 的 SSH 账户分别管理。

在自己电脑的终端执行：

```bash
ssh ubuntu@159.75.3.176
```

SSH 密码或获准使用的密钥请向服务器提供者私下索取，仓库不保存密码、私钥、会话令牌或服务器私有配置。输入 SSH 密码时终端不显示字符，输入后回车即可。使用密钥时可执行 `ssh -i /你的私钥路径 ubuntu@159.75.3.176`。有 sudo 权限的协作者可管理下文的系统服务。

也可以使用 VS Code 的 Remote - SSH，连接同一地址后打开自己的源码目录，直接在服务器的 Linux 环境中编辑和构建。项目依赖 Linux 的进程、Unix socket 和 systemd；macOS 本机可编辑代码，构建运行使用 Linux 服务器或 Linux 虚拟机。

## 当前线上部署

| 项目 | 当前值 |
| --- | --- |
| 服务器 | 项目成员提供；2 核 CPU、2 GB 内存、40 GB 系统盘 |
| SSH 用户 | `ubuntu` |
| 公网网页入口 | `https://159.75.3.176/`，Caddy 提供 HTTPS |
| 主服务 | `tileflow.service`，独立用户 `tileflow` 运行 |
| 后端监听 | `127.0.0.1:18080`，通过 Caddy 对外访问 |
| 工作进程 | 4 个真实 worker；主服务按 128 像素图块派发 |
| 主服务演示延时 | 每个图块 1000 ms，便于课堂观察 |
| 可执行程序 | `/opt/tileflow/bin/tileflow` |
| 网页静态文件 | `/opt/tileflow/web/` |
| 自建文件系统镜像 | `/var/lib/tileflow/disk.img`，1 GiB |
| 网页现场控制服务 | `tileflow-control.service` |
| 控制服务程序 | `/opt/tileflow/control/helper.py` |
| 控制服务 socket | `/run/tileflow-control/control.sock` |
| 控制服务配置 | `/etc/tileflow-control/config.json`，仅 root 可读 |
| 备份和操作记录 | `/var/lib/tileflow/control/`，仅 root 可访问 |
| 主服务单元 | `/etc/systemd/system/tileflow.service` 及其 drop-in |
| 主服务环境配置 | `/etc/tileflow/tileflow.env`，仅 root 可读 |
| HTTPS 配置 | `/etc/caddy/Caddyfile`、`/etc/caddy/tileflow.caddy` |
| 既有部署源码快照 | `/home/ubuntu/tileflow-deployment/live-source/` |
| 早期构建目录，可能未同步 | `/home/ubuntu/tileflow-deployment/live-build/` |

服务已配置开机启动和异常退出后重启。重启主服务会使内存中的网页登录会话失效，重新点选账户即可；图像任务保存在镜像内。不要删除镜像，异常退出后也应保留镜像同目录的 `.tileflow-journal` 文件，供下次启动重放。

`live-source` 是此前上传的部署源码快照，可能没有 `.git`，不要直接在这里执行 `git pull`。下面使用新的 `~/tileflow-os` Git 工作目录进行协作，保留原部署目录便于对照。

## 虚拟磁盘与任务管理

云端使用 1 GiB 镜像，数据区约 992 MiB。工作台「任务管理」可查看容量、删除所选历史任务或清理已完成任务。普通账户仅管理本人任务，管理员能管理全部任务。演示模式下任何可访问网页的人都可选管理员，重要数据请另行保留备份。数据块使用达到 80% 时提醒，达到 95% 后暂停新任务。没有自动清理。

整盘恢复会同时还原原来的容量。若恢复了旧的 256 MiB 备份，需要停服、保留原盘并用 `tileflow --grow 原镜像 新镜像 1024` 重新迁移，校验后切换，保持镜像所有者为 tileflow，权限为 0600。只改启动参数不能扩展旧盘。

## 先熟悉哪些功能可以现场运行

先用两个标签页分别登录普通用户和管理员。详细操作见 [README 的双端演示步骤](../README.md#两台电脑怎样一起演示)。

1. **提交图片和观察进度**。空闲时登录或刷新，三个账户都显示彩色湖山原图。点击任务列表可查看历史结果。Alice 或 Bob 点击「运行样例」，管理员预览会自动跟随。云端普通样例 108 块，高优样例 30 块。四个进程并行，每块增加 1 秒教学延时。单独运行时分别约需 28 秒和 8 秒。
2. 普通任务积压时插入高优任务，观察下一次实际派发。管理员可切换优先级、FIFO、SJF、SRTF、RR、MLFQ 六种策略。这些策略调度的是本项目的图块作业；SRTF、RR、MLFQ 在图块边界切换，不会暂停正在执行的 OpenCV 运算。
3. 在忙碌进程旁点「终止」，对照两端的调度提示和图块尝试记录。终止进程与插入高优的提示各占一行，结束后保留 12 秒。高优任务结束时，管理员预览会切回继续执行的普通任务。手动查看历史时点「回到实时」恢复跟随。任务完成后下载 PNG 并校验结果。
4. 实验台中的磁盘与 inode 查询当前镜像。LRU 缓存直接对比两种容量，回放临时镜像的实测读取记录。默认 16 格和 17 格首次命中差异在第 30 步。选择「两张图来回切换」可以同时观察 24 格和 32 格缓存。
5. “调度对比”点击“开始对比”会新运行所选策略，显示进度，完成后回放真实时间线和比较实测中位数。当前标准负载共 186 块，其中高优任务 63 块。
6. 管理员调度台下方、“运行记录”上方的[恢复实验](https://159.75.3.176/#recovery)默认展开，可强杀主服务并等待恢复、创建整盘备份、选择已有备份恢复。控制进程独立运行，主服务短暂断开时仍可报告进度。恢复实验内可展开旧记录作为补充证据。

恢复会把任务数据回到所选备份时刻。操作前请与正在使用网页的同学协调；网页确认框会显示备份信息与恢复影响，勾选确认后才能提交，并先保存当前状态。控制服务最多保留 8 份备份（包含恢复前的自动备份），同一时间只执行一项控制操作。完整机制见[网页现场实验部署说明](../deploy/README.zh-CN.md)。

## 获取代码并进行开发

首次在服务器上取得 Git 工作目录：

```bash
cd ~
git clone --branch main https://github.com/genius-horse/tileflow-os.git
cd tileflow-os
git status
```

本次交接代码位于 `main`。已有工作目录时，先检查未提交修改，再更新主分支：

```bash
cd ~/tileflow-os
git status
git switch main
git pull --ff-only origin main
```

有自己的修改时先保存或提交，不要使用 `reset --hard` 覆盖。建议每项改进新建分支，完成后提交 Pull Request，由大家确认后合并：

```bash
git switch -c codex/你的改进名称
# 编辑、构建、测试后再提交
git add 你实际修改的文件
git commit -m "说明这次改进"
git push -u origin HEAD
```

向 GitHub 推送需要该仓库的写入权限及自己的 GitHub 身份验证；SSH 登录云服务器不会自动获得 GitHub 写入权限。

常见代码入口：

| 想修改的内容 | 主要位置 |
| --- | --- |
| 调度策略与估算规则 | `include/tileflow/scheduling.hpp`、`src/service.cpp` |
| 进程派发、HTTP API、任务恢复、状态增量 | `src/service.cpp` |
| 图像计算与图块邻边 | `src/worker.cpp`、`src/seams.cpp` |
| inode、位图、LRU、日志 | `src/disk.cpp`、`include/tileflow/disk.hpp` |
| 磁盘命令、缓存实验与备份恢复 CLI | `src/storage_cli.cpp` |
| 主工作台、图片逐块显示 | `web/app.js`、`web/index.html`、`web/styles.css` |
| 标签页独立会话 | `web/session.js` |
| 磁盘、LRU 与实验台 | `web/lab.js`、`web/cache-lab.js`、`web/lab.css` |
| 调度过程可视化 | `web/process-visuals.js`、`web/process-visuals.css` |
| 现场实验交互与独立控制进程 | `web/control.js`、`control/helper.py` |
| 可重复验收 | `tests/`、`scripts/`、`control/test_*.py` |

修改 JS/CSS 后，也要更新 `web/index.html` 中对应资源的版本参数，方便浏览器取得新文件。

## 独立构建和测试

服务器已有构建环境。新 Ubuntu 环境所需依赖为 `build-essential cmake libopencv-dev python3 git`。2 GB 内存的机器使用单任务编译，避免并行编译抢占演示服务内存：

```bash
cd ~/tileflow-os
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build -j 1
(cd build && ctest --output-on-failure)
python3 scripts/acceptance.py --binary "$PWD/build/tileflow" --evidence /tmp/tileflow-prepublish.json
```

上述验收使用临时镜像和独立测试服务。不要把验收脚本指向正在演示的 `/var/lib/tileflow/disk.img`。

需要单独浏览开发版本时，在另一 SSH 会话启动：

```bash
cd ~/tileflow-os
TILEFLOW_DEMO_LOGIN=1 ./build/tileflow \
  --image /tmp/tileflow-dev.img --port 18081 \
  --tile-size 128 --demo-delay-ms 1000
```

在自己电脑的另一个终端转发测试端口：

```bash
ssh -N -L 18081:127.0.0.1:18081 ubuntu@159.75.3.176
```

然后打开 `http://127.0.0.1:18081`。该版本有自己的临时镜像，不影响线上任务；网页控制 helper 仍是线上固定服务，开发时不要把临时服务接入线上控制 socket。测试结束在启动终端按 Ctrl+C，关闭转发终端。持久化测试数据请使用自己工作目录内的专用镜像路径。

## 把已验证的代码更新到现有服务器

只有编辑或 `git pull` 不会改变 `/opt/tileflow` 中的线上版本。发布前先确认大家没有正在提交任务，实验台也没有进行中的对比、备份或恢复。先完成上面的构建和测试，再执行以下步骤。

### 1. 记录版本，停止服务并离线备份

在同一个 SSH shell 中执行，后续仍使用这里设置的 `tileflow_release` 变量：

```bash
cd ~/tileflow-os
git status --short
git rev-parse HEAD
tileflow_release="/var/backups/tileflow-code-$(date -u +%Y%m%dT%H%M%SZ)"
sudo install -d -m 700 "$tileflow_release"
git rev-parse HEAD | sudo tee "$tileflow_release/new-source-commit.txt" >/dev/null
sudo systemctl stop tileflow-control.service tileflow.service
sudo cp -a /opt/tileflow "$tileflow_release/installed"
sudo /opt/tileflow/bin/tileflow --backup \
  /var/lib/tileflow/disk.img "$tileflow_release/disk.img"
```

备份命令失败时先停止发布，保留报错并执行 `sudo systemctl start tileflow-control.service tileflow.service` 恢复服务。不要跳过失败的备份继续替换代码。这里的备份放在 root 私有目录，属于发布留档，不会自动加入网页的备份列表。

### 2. 安装程序、网页与现场实验脚本

```bash
sudo install -o root -g root -m 755 build/tileflow /opt/tileflow/bin/tileflow
sudo cp -a web/. /opt/tileflow/web/
sudo chown -R root:root /opt/tileflow/web
sudo install -o root -g root -m 644 control/helper.py /opt/tileflow/control/helper.py
for script in acceptance.py recovery_acceptance.py extension_evidence.py seam_acceptance.py; do
  sudo install -o root -g root -m 644 "scripts/$script" "/opt/tileflow/scripts/$script"
done
```

这些命令更新应用文件，沿用现有 systemd、环境变量和 Caddy 配置，不覆盖线上镜像及控制服务记录。若本次改动删除了旧网页文件，检查安装目录并按这次差异处理，不要清空数据目录。更改 systemd 单元、安装布局或控制配置时，先阅读[部署说明](../deploy/README.zh-CN.md)和 [control/README.md](../control/README.md)，再单独安排配置迁移；日常更新不需要重新运行初次安装脚本。

### 3. 启动并验证

```bash
sudo systemctl start tileflow-control.service tileflow.service
sudo systemctl is-active tileflow.service tileflow-control.service caddy.service
curl --fail --show-error http://127.0.0.1:18080/api/health
curl --fail --show-error https://159.75.3.176/api/health
sudo journalctl -u tileflow.service -u tileflow-control.service -n 60 --no-pager
```

刷新网页并重新选择账户，检查旧任务仍在，再运行一个样例，观察逐块更新并下载结果。管理员确认实验台可用。仅更新应用代码时无需重启 Caddy。

如果安装或启动失败，在确认没有进行中的控制操作后，可恢复本次留档的程序文件：

```bash
sudo systemctl stop tileflow-control.service tileflow.service
sudo cp -a "$tileflow_release/installed/bin/." /opt/tileflow/bin/
sudo cp -a "$tileflow_release/installed/web/." /opt/tileflow/web/
sudo cp -a "$tileflow_release/installed/control/." /opt/tileflow/control/
sudo cp -a "$tileflow_release/installed/scripts/." /opt/tileflow/scripts/
sudo systemctl start tileflow-control.service tileflow.service
```

这是恢复程序版本，保留现有任务数据。若修改涉及磁盘格式，必须先设计迁移与回退方案，再发布；不要直接用旧程序打开新格式镜像。需要回到旧数据时优先使用网页“恢复此备份”，它会保存恢复前状态并验证结果，具体语义见部署说明。

## 日常管理与排查

```bash
# 服务状态与最近日志
sudo systemctl status tileflow.service tileflow-control.service caddy.service --no-pager
sudo journalctl -u tileflow.service -n 80 --no-pager
sudo journalctl -u tileflow-control.service -n 80 --no-pager
sudo journalctl -u caddy.service -n 80 --no-pager

# 内存、磁盘与进程；free 的 available 比单纯 free 更有参考价值
free -h
df -h / /var/lib/tileflow
ps -eo pid,ppid,rss,comm --sort=-rss | head -n 12

# 检查当前启动参数和配置文件位置；不要把私有环境文件贴到仓库
sudo systemctl show tileflow.service -p ExecStart -p FragmentPath -p DropInPaths
```

网页无法访问时，先检查三个服务，再分别测试本机与公网 `/api/health`。主工作台正常而现场控制不可用时，检查 `tileflow-control.service` 日志及 Unix socket 代理。2 GB 机器避免同时编译、跑多套实验和上传大图；当前比较实验有独立资源限制，内存不足时应等待空闲后重试。

样例每秒左右出现一批图块是当前演示延时；长时间无更新则检查服务、网络与日志。网页已采用任务增量更新、后台降频及图片合帧，关闭的实验台不会反复下载完整回放。修改性能时分别观察实际任务耗时、请求体大小与浏览器绘制，避免把回放速度当成调度实测时间。

课程演示不需要长期公开 SSH 凭据。服务器访问权限、费用和演示结束后的保留安排，由服务器提供者与协作者自行确认；代码和无敏感信息的操作说明保存在此仓库，密码与私钥通过私下渠道交接。
