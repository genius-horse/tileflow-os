# TileFlow OS

TileFlow OS 是一个 Linux 操作系统课程项目。C++ 服务将图像按矩形切分，使用 Unix 域套接字分发给独立工作进程，在固定容量的 inode 镜像中提交结果，并把真实调度事件显示在浏览器里。

**在线演示：[https://159.75.3.176/](https://159.75.3.176/)**。当前部署在项目成员自行提供的 2 核、2 GB 云服务器上，首页选择 Alice、Bob 或管理员即可进入。服务器由提供者管理，SSH 凭据由提供者私下交给协作者。

**参与维护请先读：[云服务器登录、开发与发布交接说明](docs/CLOUD_SERVER.zh-CN.md)**，包含 SSH 登录、线上目录、拉取代码、构建测试、保留磁盘数据的更新步骤，以及故障排查。

## 构建与启动

要求 Linux、C++17、CMake 3.16+、OpenCV 4.2+。在 Ubuntu 可安装 `build-essential cmake libopencv-dev python3`。HTTP 和 JSON 依赖随项目提供，前端在浏览器中直接运行。

```bash
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build -j 2
(cd build && ctest --output-on-failure)
TILEFLOW_DEMO_LOGIN=1 ./build/tileflow --image disk.img --port 8080
```

首次启动会初始化镜像，之后复用原镜像。浏览器访问 `http://127.0.0.1:8080`。远程运行时，在 VS Code Remote SSH 转发 8080，或在客户端执行 `ssh -N -L 8080:127.0.0.1:8080 YOUR_HOST` 后用同一地址访问。

课程演示模式通过 `TILEFLOW_DEMO_LOGIN=1` 启用。登录首页提供 Alice、Bob、管理员三张卡片，任意设备直接点选即可进入，不填写用户名或密码，没有首次验证或一小时快捷授权限制。Alice、Bob 分别查看本人的任务；管理员查看全部任务、工作进程及实验台。右上角「切换账户」返回选择页。不同设备并行演示仍各用自己的浏览器会话。

演示模式由服务端启动配置决定，浏览器不能更改模式或自定义角色。它不依赖网页控制 helper 完成登录。未启用演示模式时仍保留原密码登录方式，可用 `TILEFLOW_ALICE_PASSWORD`、`TILEFLOW_BOB_PASSWORD`、`TILEFLOW_ADMIN_PASSWORD` 配置；原自动验收脚本默认验证此模式。服务监听本机回环地址，远程演示可通过 SSH 转发或 HTTPS 反向代理访问。

默认启动四个 worker，切块大小为 256 像素，镜像容量 256 MiB。用 `./build/tileflow --help` 查看参数。上传支持 PNG/JPEG，单文件最大 24 MiB，解码上限 16,777,216 像素。操作为灰度、反色和 5×5 高斯模糊，输出为 PNG。

管理员可在就绪队列面板选择并应用六种策略；`--policy` 可设置启动策略。切换只影响后续图块派发，正在执行的 OpenCV 图块继续完成。默认仍是课程要求的非抢占优先级调度。

| 策略 | 此项目的实际派发规则 |
| --- | --- |
| `priority` | 优先取高优图块，同级按入队顺序。 |
| `fifo` | 所有图块统一按入队顺序。 |
| `sjf` | 首次选择估算总工作量最小的作业，持续派发该作业直到其等待图块耗尽。 |
| `srtf` | 每有空闲进程重新选择估算剩余工作量最小的作业，在图块边界让其他作业先运行。 |
| `rr` | 作业轮流各派发一个图块。 |
| `mlfq` | 三个反馈级，同级作业轮转；派发配额分别为 1、2、4 块，用满后降级；有就绪作业等待满 16 次派发时统一提升。 |

这里的 SRTF、RR、MLFQ 是适用于图块任务的协作式版本，不是 Linux CPU 调度器，也不暂停正在计算的图块。工作量按像素数及操作权重估算：灰度/反色为 1，5×5 模糊为 25；数值不是毫秒。反馈级别、配额与选择原因随真实派发事件保存。动态切换不改变磁盘格式；服务重启后使用启动参数中的策略，并从镜像恢复未完成图块。

## 现场演示

网页按标签页保存登录状态，同一浏览器的普通标签页可分别选择 Alice、Bob 和管理员。刷新保留当前页账号，复制页会先领取独立会话；切换或退出只撤销当前页的凭证。图片、图块和下载也使用当前页的登录请求，凭证不放进 URL。旧 Cookie 客户端仍可用于命令行验收。

网页通过状态 epoch 和任务增量减少重复传输：初次或状态历史失配时读取完整快照，其后只更新变化及正在处理的任务；旧客户端仍获得完整状态。前台运行时约 650ms 刷新，空闲 1500ms，后台 2500ms；图片解码按 50ms 合帧。实验台关闭且无现场操作时不轮询控制服务，打开后先读取摘要，完整回放按运行编号仅加载一次。“运行样例”的每图块演示延时由服务参数决定，与网页刷新速度分别控制。

1. 以 `--tile-size 128 --demo-delay-ms 3000` 启动演示。管理员登录，点「运行样例」提交普通优先级灰度作业。
2. 普通队列有等待图块时，直接点「插入高优」。队列卡会显示插入后的首次实际派发，以及接手的 PID。也可在同一浏览器的两个普通标签页分别登录 Alice 和 Bob，通过「新建任务」提交各自的任务。
3. 点忙碌 PID 旁的「终止」并确认。工作台会在收到退出事件后定位实际受影响的图块，显示入队和重试状态。在 Linux 终端也可以用 `kill -KILL PID` 终止该服务的某个忙碌 worker。
4. 在「全局进程时间线」点击失败区间，查看旧 PID、重新入队、再次派发和成功提交。管理员可在同一横轴查看同期任务，普通用户只看到自己的任务。点「导出轨迹」可得到 Perfetto 可读的 Chrome Trace Event JSON。
5. 完成后点「校验结果」，从镜像读取原图与最终 PNG，对照整图 OpenCV 运算。对模糊作业还能展开「图块接缝实验」，比较带两像素邻边的实际结果与省略邻边的分块计算，热图标出后者的差异位置。
6. 展开「实验台」，从 `/jobs` 点进文件查看 inode、物理块号和分配位图。「LRU 缓存」按钮会在独立临时镜像冷启动实验。安装[网页控制服务](deploy/README.zh-CN.md)后，「调度对比」可现场运行 1–3 轮真实比较；「恢复实验」可强杀主服务、创建整盘备份并选择备份恢复。操作进度独立于主服务，短暂断线时仍会更新；恢复后需要重新登录。恢复实验的旧记录可单独展开查看。

![两个任务共享 PID 时间线，高优先级先获派发，右侧显示同一图块由新进程重试并提交](docs/evidence/dispatch-trace.png)

```bash
./build/tileflow --serial grayscale web/demo-workbench.jpg /tmp/tileflow-reference.png
./build/tileflow --compare /tmp/tileflow-reference.png /path/to/download.png
```

## 自动验收与实验

```bash
python3 scripts/acceptance.py --binary build/tileflow --evidence acceptance.json
python3 scripts/acceptance.py --binary build/tileflow --benchmark --repeats 6 --evidence web/experiments/scheduling.json
python3 scripts/acceptance.py --binary build/tileflow --benchmark --policies priority,fifo,sjf,srtf,rr,mlfq --repeats 1 --evidence six-policies.json
python3 scripts/recovery_acceptance.py --binary build/tileflow --evidence docs/evidence/recovery.json
python3 scripts/extension_evidence.py --binary build/tileflow
python3 scripts/seam_acceptance.py --binary build/tileflow --evidence docs/evidence/seams.json
```

验收脚本启动独立的临时服务和镜像，检查账户权限、四进程并行、按优先级派发、两种进程终止方式、结果去重、串行逐像素对照以及重启后下载。策略实验关闭演示延时，用相同作业、进程数与提交脚本比较 FIFO 和优先级调度，记录各轮实际等待与完成时间。[集成验收事件与图像校验](docs/evidence/acceptance.json)

实验台的「LRU 缓存」按「选一个实验 → 看缓存怎么变 → 比较结果」展示，默认比较 16 格与 17 格。点击「开始实验」后，在临时镜像上实际执行相同访问序列，再按容量回放缓存变化。主视图只显示当前缓存、当前访问和两项读取计数，最终命中率用条形图比较；容量自定义、物理块映射、读取前后及正式服务累计统计收在折叠详情中。每步来自 `Disk` 的真实缓存快照；暂停、单步和速度只控制回放，不改变服务器缓存算法或实验计数。

容量可选 0–32 块，一次比较最多八种容量。预设包括：经典四块/12 次访问、24 块/96 次热点访问、32 块/128 次顺序扫描，以及默认的「常用数据与顺序读取」：17 块/116 次访问。默认实验先重复读取常用数据，再穿插其他数据，16 格和 17 格都能命中，17 格能保留更多数据。真实记录中，两者分别命中 48 次（41.4%）和 99 次（85.3%），17 格少读 51 次磁盘。旧无参数 CLI 和空请求仍运行经典序列；`--cache-bench locality|scan|thrash|classic` 选择新场景。

「调度对比」点击「开始对比」即可运行，默认六种策略各一轮。「调整策略和轮数」收纳自定义选项；运行时主视图显示当前策略、整体进度、三个任务与四个工作进程，详细队列、PID 和日志折叠展示。完成后可回看时间线，直接定位高优任务到达和随后实际派发；队列计数、事件编号与派发依据收在回放详情中。下方各策略实测中位数沿用原有展示。测量关闭演示延时，回放速度不会改变原始等待时间。旧实验没有过程数据时仅显示原有统计，不补造轨迹。

新版现场对比可勾选 2–6 种策略，每种 1–3 轮，采用相同的普通大模糊任务（117 块）、普通小反色任务（6 块）和高优模糊任务（2049×1537，63 块），共 186 个图块。高优任务约占三分之一，可观察连续多块派发；回放图例按实际记录标出各任务块数。各轮交替运行顺序，统计高优等待、大任务及小任务完成时间；每个策略共享相同输入、四个工作进程与零演示延时。

```bash
python3 scripts/process_visualization_acceptance.py --url http://127.0.0.1:8080 --repeats 1 --evidence process-visualization.json
python3 scripts/cache_scenarios_acceptance.py --binary build/tileflow --url http://127.0.0.1:8080 --evidence cache-scenarios.json
```

上述验收需要启用网页控制服务；它仅创建一个受资源限制的独立调度实验，核对缓存真实轨迹和调度实时进度，不强杀或恢复主服务。课程演示模式不需要提供密码。密码模式下通过 `--credentials` 指定本机私有 JSON 文件，不能把密码放进命令行或源码。

接缝实验使用常量图、单图块、跨边界的突变图、长图和宽图检查差异计数和热图像素。用 256 像素分块处理 1025×769 的随附样例，带邻边结果差异为 0，省略邻边后有 6233 个像素改变。不同的输入图像或切块大小会产生不同的差异数量。[逐像素对照与热图校验](docs/evidence/seams.json)

![128 像素分块演示，带邻边的结果逐像素一致，省略邻边后沿内部块边界出现差异](docs/evidence/blur-boundaries.png)

### 四项课程拓展的实测结果

- **服务异常恢复**。在 20 个图块中有 4 个落盘、4 个执行中时向调度主进程发 SIGKILL，重启后保留前 4 块，只重新派发缺失的 16 块。最终 788,225 个像素与整图串行结果一致。单独在“图块落盘、清单尚未更新”的窗口中重启，已提交块的重复派发数为 0。两种 4 MiB 镜像写满场景均保留失败状态。[原始事件和校验](docs/evidence/recovery.json)
- **LRU 块缓存**。用 `--cache-blocks N` 设置文件数据块缓存容量，0 关闭。相同的 12 次冷启动读取、容量为 0、1、2、4 块时，分别命中 0、0、5、8 次。网页和 `./build/tileflow --cache-bench` 共用一次真实磁盘实验。[缓存和磁盘验收](docs/evidence/storage.json)
- **整盘备份恢复**。离线复制一份含成功作业的 16 MiB 镜像，再从备份恢复到新路径。三份镜像 SHA-256 相同。恢复后可以打开原作业目录，下载的 PNG 字节相同。服务持有源镜像或目标已存在时命令会退出。[备份与下载校验值](docs/evidence/storage.json)
- **调度策略对比**。6 组配对实验交替运行优先级与全局 FIFO，固定图像、4 个进程、切块尺寸和提交条件，关闭演示延时。普通模糊图为 3073×2049，高优灰度图为 129×97，普通队列出现积压后提交高优作业。[逐轮数据与输入哈希](web/experiments/scheduling.json)

以下是旧版双作业负载保存的 6 轮记录；新版三作业现场实验以各次运行编号和输入参数为准。

| 旧版 6 轮中位数，毫秒 | 优先级 | 全局 FIFO |
| --- | ---: | ---: |
| 高优作业等待首次派发 | 128.5 | 8516 |
| 高优作业提交至完成 | 255 | 9016 |
| 普通作业提交至完成 | 9721.5 | 9567.5 |
| 整批作业耗时 | 9721.5 | 9669 |

这组负载下，高优作业在 6 组中均更早获得首次派发。普通作业在 5 组中耗时增加，整批耗时各有 3 组增加和缩短。等待时间从服务接纳作业算到首次派发，测量包含通信和镜像写入。

停止持有镜像的实例后，可以用两个新文件名完成备份与恢复。

```bash
./build/tileflow --backup disk.img course-backup.img
./build/tileflow --restore course-backup.img course-restored.img
./build/tileflow --image course-restored.img --port 8080
```

仓库中已有的英文 [课程报告](docs/TileFlow%20OS%20Course%20Report.docx) 与 [答辩幻灯片](docs/TileFlow%20OS%20Defense.pptx) 对应上一版。当前实现和可复现实验见此页与验收脚本。

## 实现

- **调度与 IPC**：`src/service.cpp` 按图块从两条 FIFO 队列派发，默认高优先，同级以入队顺序为准。每个槽位持有一条 Unix stream 套接字、实际的子进程 PID 和至多一个执行尝试。退出时用 `waitpid` 回收并重新派发未提交的图块。完整回包通过尝试编号、尺寸和字节数校验，写入镜像后才增加完成数。
- **图像**：`src/worker.cpp` 用 OpenCV 完成解码、运算和编码。5×5 高斯模糊从原图提取额外两像素，回传中心区域。最终图像从镜像中已提交的图块按坐标重建。
- **文件系统**：`src/disk.cpp` 实现 4096 字节块、超级块、inode 表、数据块位图、目录项与直接/间接块。服务端独占镜像。创建或替换先为完整内容分配空间并写入，再提交 inode 等元数据，镜像空间不足时回滚尚未提交的分配。每个作业位于 `/jobs/ID`，保存上传字节、`meta.json`、已提交图块和 `final.png`。
- **可视化**：页面轮询服务端状态和递增事件编号。Canvas 从已落盘的 PNG 加载图块，时间条与图块历史用服务端记录的真实 PID、执行时间及状态绘制。

首次派发前持久化图块的尝试编号和 PID。启动时根据镜像内的实际图块文件恢复，进行中的尝试保留到重启时的观测上限。元数据事务使用有界重做日志，先写新数据块并同步，再公布元数据。服务异常退出后请保留原路径的镜像及同目录的 `.tileflow-journal` 文件，重新打开以完成重放，之后用备份命令移到新位置。故障注入覆盖 Linux 进程被强杀，物理掉电未实测。事件流保留当前运行最近 4096 条，图块尝试历史随作业元数据保存。

## 依赖与参考

- [cpp-httplib](https://github.com/yhirose/cpp-httplib) 提供 HTTP 传输和 multipart 解析，MIT。固定版本及许可证位于 `third_party/`。
- [nlohmann/json](https://github.com/nlohmann/json) 提供 JSON 读写，MIT。固定版本及许可证位于 `third_party/`。
- [OpenCV](https://github.com/opencv/opencv) 提供图像运算，按实际链接的版本适用其 [许可证](https://opencv.org/license/)。
- [xv6 磁盘结构](https://github.com/mit-pdos/xv6-riscv/blob/riscv/kernel/fs.h) 与 [块分配实现](https://github.com/mit-pdos/xv6-riscv/blob/riscv/kernel/fs.c) 用作文件系统结构参考。[Ray 任务状态](https://docs.ray.io/en/latest/ray-observability/reference/doc/ray.util.state.common.TaskState.html) 用作区分任务与执行尝试的参考。
- 崩溃恢复参考了物理重做日志、同步顺序与任务尝试保留，再按本项目镜像格式、独立进程和调度策略实现。[xv6 提交与重放](https://github.com/mit-pdos/xv6-riscv/blob/riscv/kernel/log.c) · [SQLite 原子提交](https://www.sqlite.org/atomiccommit.html) · [Ray 重派实现](https://github.com/ray-project/ray/blob/master/src/ray/core_worker/task_manager.cc)
- 轨迹从浏览器导出后可在 Perfetto UI 中用 Open trace file 打开，按实际 PID 检查执行区间和瞬时事件。[Perfetto 支持的轨迹格式](https://perfetto.dev/docs/getting-started/other-formats)
- 进程泳道、任务色块、队列计数和渐进拼图的布局参考 [Perfetto](https://perfetto.dev/docs/visualization/perfetto-ui#track-event-selections)、[Dask Dashboard](https://docs.dask.org/en/stable/dashboard.html#task-stream)、[bull-board](https://github.com/felixmosh/bull-board) 和 [Leaflet rastercoords](https://commenthol.github.io/leaflet-rastercoords/)。工作台使用原生 CSS、Canvas 和 JavaScript。
- 登录封面和两种演示样例取自同一张内置 ImageGen 图。普通图位于 `web/demo-workbench.jpg`，高优图位于 `web/demo-priority.jpg`。画面提示词描述了蓝调时刻的雪峰、松林与静水，铜橙和淡紫晚霞倒映在湖面，并要求画面有均匀分布的纹理。
