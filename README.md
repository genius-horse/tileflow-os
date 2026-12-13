# TileFlow OS

TileFlow OS 是一个运行在 Linux 上的操作系统课程项目。浏览器提交图片，C++ 主进程把图片切成图块，分配给 4 个工作进程并行计算。每个图块写入自建的 inode 文件系统后，网页更新对应区域。通过同一张图片可以观察任务调度、进程退出与重试、磁盘分配和故障恢复。

[打开云端演示](https://159.75.3.176/) · [本地启动](#本地启动) · [云服务器登录与发布](docs/CLOUD_SERVER.zh-CN.md) · [网页控制服务部署](deploy/README.zh-CN.md) · [自动验收](#自动验收)

> 云端使用项目成员提供的 2 核、2 GB 内存、40 GB 系统盘服务器，课程文件系统使用其中的 1 GiB 镜像。网页启用了免密选角，任何能访问网页的人均可选择管理员，删除任务或恢复整盘。演示请使用公开样图，避免上传私人资料。SSH 权限由服务器提供者单独分配，推送到 GitHub 不会自动发布到服务器。

## 两台电脑怎样一起演示

两台电脑分别打开[同一网址](https://159.75.3.176/)。只有一台电脑时，用同一浏览器打开两个普通标签页，分别选择 **Bob** 和 **管理员**。Alice 也可以承担普通用户的操作。

| 步骤 | 普通用户 | 管理员 | 对照观察 |
| --- | --- | --- | --- |
| 1. 确认连接 | 点击右上角「在线」 | 在「就绪队列」确认策略为「优先级」，需要切换时点「应用」 | 在线列表标明角色和当前页。同一浏览器的两个标签页通常归为一台设备 |
| 2. 启动任务 | 点「运行样例」 | 看「图像预览」和「工作进程」 | 普通样例为 1536 × 1152 的灰度任务，共 108 块。两边都能看到进度 |
| 3. 插入高优 | 留意顶部调度提示和预览角标 | 普通队列还有待派发图块时点「插入高优」 | 高优样例为 768 × 576 的反色任务，共 30 块。管理员预览跟随实际派发，完成后切回仍在执行的普通任务 |
| 4. 模拟进程退出 | 观察自己的图块重新排队、重试和提交 | 在普通任务仍在执行时，点一个忙碌 PID 旁的「终止」，再点「确认终止」 | 服务器补充工作进程。未提交的图块重新入队，成功提交的图块保留 |
| 5. 核对结果 | 完成后点「校验结果」，再「下载 PNG」 | 在「全局进程时间线」点失败区间，查看「图块尝试记录」 | 对照旧 PID、接手的 PID 和提交结果。像素差异为 0 表示与整图计算结果一致 |

**优先级在图块边界生效。** 已经开始计算的图块会先完成。空闲进程优先领取高优图块，普通任务可能仍有部分图块在执行。要验证这一点，可查看「高优到达后的首次派发」和同一时间段的 PID。点「导出轨迹」可在 [Perfetto](https://ui.perfetto.dev/) 打开导出的 JSON。

![高优任务首次派发和工作进程重试的时间线](docs/evidence/dispatch-trace.png)

### 现场观察服务器和磁盘

- **服务器资源**。管理员在工作台顶部查看主机 CPU、内存、镜像所在分区的使用率。点击「进程详情」展开最近 30 次采样和各进程的 PID、CPU、驻留内存及正在计算的图块。主机 CPU 以所有核心为 100%，进程 CPU 以单核为 100%。第一帧及新进程需要两次采样才能计算 CPU，期间显示「—」。后端按需采集，两次采样至少相隔一秒，多标签页共享采样结果。
- **磁盘与 inode**。管理员打开「实验台 → 磁盘与 inode」，由另一台电脑运行样例。顶部显示整张图片写入了多少个图块，下方的连线从文件经过 inode 和物理块号，指向数据块位图中的对应位。开始时显示原图，处理时跟随最近写入的图块，完成后切到最终图片。连线图只画前 4 个数据块，完整块号可在下方展开。每列按实际块号读取位图，1 表示已占用，0 表示空闲。当前文件的块通常都为 1。点击某一列可固定当前文件并定位到详细位图中的对应块，点「回到实时」继续跟随。
- **查看文件目录和磁盘位图**。展开后可切换任务，或点「全部目录」从 `/jobs` 浏览。选中「最终图片」后，文件路径旁会分别列出存放图片内容的数据块和记录块地址的索引块。
  - **全盘概览**显示虚拟磁盘整个数据区的使用率。每格代表一段连续的物理块，绿色越亮表示占用比例越高，紫框标出含有当前文件的区域。点击某格可放大查看。
  - **局部放大**每次最多展示 128 块，每格对应一个 4 KiB 物理块。紫色是当前文件，绿色是其他占用，深色是空闲。勾选「只看含当前文件的区段」，用「上一段」「下一段」跳过无关区域。全盘使用率低时，某个局部区段仍可能全部占满。
  - **查看全部物理块号**按文件内容顺序列出数据块，末尾单列索引块，每页最多 40 个。点击块号可跳到对应区段，白框和圆点标记所选块。点「回到实时」恢复自动跟随。
  - 黄色表示新分配，粉色表示刚释放。「全盘最近变化」比较相邻两次采样的位图，同一块在两次采样之间释放又分配时可能看不到变化。
- **跨设备恢复通知**。保持两台设备登录，管理员在「恢复实验」发起强杀主服务、整盘备份或恢复。另一台设备通过独立控制服务接收操作进度。服务恢复后，免密演示模式可点「重新进入」返回原角色。重新登录后按该账户可见的任务汇总本次保留、待续算及中断图块。网络中断或短操作可能只看到结果。单个工作进程退出仍使用工作台的调度提示。仅启动 C++ 主服务时没有独立恢复通知。

### 工作台新增功能

- **同步调度提示**。高优任务和进程终止各占一行。普通任务没有图块在执行时，角标显示「等待派发」。重试成功或高优任务结束后，提示保留 12 秒。其他用户只收到概要，具体任务号、图块号和 PID 仅对管理员和任务本人可见。
- **自动跟随与历史查看**。空闲时登录或刷新会看到彩色湖山原图。点击上方任务列表可以查看历史结果。新任务开始时自动跟随，完成后保留处理结果。运行中手动查看其他任务时，点「回到实时」恢复跟随。
- **独立登录与在线设备**。Alice 和 Bob 各自查看、管理本人的任务，管理员可以查看全部任务。刷新保留当前页账户，「切换账户」只退出当前页。复制的标签页会领取独立会话。设备按浏览器本地标识分组，同一电脑的不同浏览器或无痕窗口可能分开显示。异常断线的标签页约 75 秒后移出名单。
- **自选图片与校验**。点「新建任务」上传 PNG 或 JPEG，选择灰度、反色或 5×5 高斯模糊。单文件上限 24 MiB，最多 16,777,216 像素。「图块」「原图」「对比」可切换预览。模糊任务完成后可展开「图块接缝实验」，点「运行边界对照」查看热图。

## 管理员实验台

展开「实验台」，选择下面四个入口。云端已安装独立控制服务。仅启动 C++ 程序也能完成图片处理、切换策略、终止单个工作进程、检查磁盘和对比 LRU 容量。

| 入口 | 怎样操作 | 影响范围 |
| --- | --- | --- |
| 磁盘与 inode | 自动跟随图块写入，点选任务、文件和物理块号查看分配与释放 | 读取正在使用的课程镜像 |
| LRU 缓存 | 选择样例，播放或逐步查看左右两组缓存 | 使用临时镜像实测，调整容量不影响主服务 |
| 调度对比 | 点「开始对比」，或先展开「调整策略和轮数」 | 控制服务启动独立实验，完成后可回放时间线和查看实测中位数 |
| 恢复实验 | 在「故障恢复」观察进程与图块，在「系统快照」创建、对比、恢复或删除备份 | 强杀、备份和恢复后要重新登录。删除备份不会中断服务 |

### LRU 容量对比

左右两边从空缓存开始，读取同一组数据，共用进度条。每格存一个 4 KiB 数据块，左上角是刚用过的块。绿色表示命中，黄色表示需要读盘。缓存满时，最久未使用的块先被淘汰。

| 样例 | 左右容量 | 读取次数 | 左右命中次数 | 首次命中差异 |
| --- | --- | ---: | --- | ---: |
| 差一格就装下 | 16 / 17 格 | 116 | 48 / 99 | 第 30 步 |
| 放大查看细节 | 16 / 24 格 | 122 | 30 / 60 | 第 29 步 |
| 来回翻相册 | 20 / 32 格 | 141 | 57 / 93 | 第 56 步 |
| 两张图来回切换 | 24 / 32 格 | 144 | 48 / 112 | 第 49 步 |

第一次演示建议选「差一格就装下」，点「首次命中差异」。第 30 步两边都读块 0，16 格需要读盘，17 格仍能命中。点「查看最终结果」可看到 17 格少读了 51 次磁盘。左右容量可自选 0–32 格，0 表示关闭缓存。点击样例恢复推荐容量，点「重新实测」重新执行读取。

### 六种调度策略

「就绪队列」中的策略作用于工作台后续派发。「实验台 → 调度对比」的策略只用于独立实验。默认六种策略各跑一轮，也可选择 2–6 种策略、每种 1–3 轮。每轮使用相同的三个作业，共 186 个图块，其中普通大模糊任务 117 块、普通小反色任务 6 块、高优模糊任务 63 块。实验关闭教学延时，可比较高优等待时间和不同作业的完成时间。

| 策略 | 派发规则 |
| --- | --- |
| 优先级 `priority` | 默认策略。先取高优图块，同级按入队顺序 |
| 先来先服务 `fifo` | 忽略优先级标签，按全局入队顺序派发 |
| 短作业优先 `sjf` | 选择估算总工作量最小的作业，连续派发到其等待图块耗尽 |
| 最短剩余时间优先 `srtf` | 每次有空闲工作进程时，重新选择估算剩余工作量最小的作业 |
| 时间片轮转 `rr` | 作业轮流各派发一个图块 |
| 多级反馈队列 `mlfq` | 同级轮转，三级配额分别为 1、2、4 块，用满后降级。就绪作业等待满 16 次派发时统一提升 |

调度单位是应用层图块，Linux 仍负责 CPU 调度。工作量按像素数乘以操作权重估算，灰度和反色权重为 1，高斯模糊为 25。切换策略不会中断已派发的图块。重启后使用启动参数 `--policy` 指定的策略。

### 故障恢复与磁盘管理

管理员打开「实验台 → 恢复实验」。强杀、备份和恢复完成后，请重新选择管理员，当前标签页会回到实验位置。

1. **观察故障恢复**。运行普通样例，等部分图块完成后，点击「强杀主服务并恢复」并确认。时间线记录从提交到服务通过健康检查的耗时，不包括剩余图块的计算。可切换「实时」「强杀前」「重启后」核对主进程与工作进程的 PID。旧记录缺少工作进程编号时只显示实时进程树。
2. **回看图片断点**。选择任务，点击「中断瞬间」查看绿色保留块、红色中断块和灰色等待块。切回「恢复进度」观察蓝色补算块增长。中断块属于待补算范围。数据来自重启时实际存在的图块文件和派发记录。每个任务只保留最近一次重启断点，旧版已结束任务缺少图块分布时不推算。图像完成后可在工作台点击「校验结果」。
3. **查看系统快照**。点击「创建整盘备份」，可填最多 32 个字符的名称。时间轴列出手动及恢复前自动备份，每份展示最多四张原图缩略图、任务数、数据块用量。展开「查看详情」核对所有任务和 SHA-256。首次预览需要校验镜像，控制服务按需只读解析，不会启动备份中的作业。
4. **验证整盘回滚**。备份后提交一个可丢弃的样例，在原快照点「对比并恢复」。先核对所有账户将移除、找回、改变进度和保留的任务，以及容量变化。对比以打开窗口时为准。点「取消」不会改变磁盘。勾选确认并提交后，系统先自动备份当前状态，再恢复所选镜像。恢复后可用自动备份回退。最多保存 8 份，满额时仍可对比。
5. **删除备份**。在「系统快照」找到要移除的手动或自动备份，点击「删除备份」。核对名称、时间、容量和编号，勾选后点击「确认删除备份」。删除不可撤销，会释放一个备份名额，不会改变当前虚拟磁盘、其他备份或正在运行的任务。免密演示模式下，任何能选择管理员的人都能执行此操作。
6. **释放空间**。点「任务管理」，勾选已结束的任务后点「删除所选」，或点「清理已完成」。确认前核对编号、账户和文件名。管理员操作涉及全部账户。运行中及排队任务受保护，已有整盘备份会保留。

部署该版本时需同步更新 C++ 可执行文件、网页资源和独立控制服务。新版控制服务使用 Python 3.9+，由管理员令牌保护的 `GET /api/control/snapshots/<id>` 只接收目录内的快照编号。预览进程以应用用户运行，仅通过只读文件描述符读取备份。单独启动主程序无法执行系统级现场操作。

1 GiB 镜像扣除元数据后约有 992 MiB 数据区。使用率达到 80% 时提醒，达到 95% 时暂停新提交。即使尚未到达阈值，空间估算或剩余 inode 不足也可能返回 HTTP 507。已接收的任务继续运行，系统不会自动删除历史任务。

## 本地启动

使用 Linux、C++17、CMake 3.16+、OpenCV 4.2+ 和 Python 3。macOS 可使用 Linux 虚拟机或远程 Linux 主机。在 Ubuntu 上执行以下命令，启动参数与课堂演示一致。

```bash
sudo apt-get update
sudo apt-get install -y git build-essential cmake libopencv-dev python3
git clone https://github.com/genius-horse/tileflow-os.git
cd tileflow-os
cmake -S . -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build -j 1
(cd build && ctest --output-on-failure)
TILEFLOW_DEMO_LOGIN=1 ./build/tileflow --image disk.img --port 8080 \
  --workers 4 --tile-size 128 --demo-delay-ms 1000 --policy priority
```

打开 [本机工作台](http://127.0.0.1:8080/)。首次启动创建镜像，后续复用该文件。省略参数时，默认图块边长为 256 像素、演示延时为 0，样例块数和处理时间会不同。服务监听回环地址。远程调试可使用 SSH 端口转发，详见[云服务器维护指南](docs/CLOUD_SERVER.zh-CN.md)。

- `TILEFLOW_DEMO_LOGIN=1` 开启免密选角与在线名单。密码模式可通过 `TILEFLOW_ALICE_PASSWORD`、`TILEFLOW_BOB_PASSWORD`、`TILEFLOW_ADMIN_PASSWORD` 设置账户凭据，在线名单关闭。
- 现场调度对比和网页整盘操作需要[额外部署控制服务](deploy/README.zh-CN.md)。在开发环境中使用独立镜像，避免连接正在演示的控制服务。
- 命令行备份、恢复和扩容需要先停止使用该镜像的服务，目标文件必须不存在。扩容不会就地修改源镜像。恢复旧备份时镜像容量随备份一起恢复。

```bash
./build/tileflow --backup disk.img course-backup.img
./build/tileflow --restore course-backup.img course-restored.img
# 将已有的 1 GiB 镜像扩展为 2 GiB 的新镜像
./build/tileflow --grow disk.img larger.img 2048
```

## 自动验收

在仓库根目录执行。以下测试启动临时实例或使用临时镜像，验收记录写到构建目录。调度通知测试覆盖管理员、任务本人和旁观用户，检查提示内容、账户隔离和自动消失。

```bash
python3 scripts/acceptance.py --binary build/tileflow --evidence build/acceptance.json
python3 scripts/tab_session_acceptance.py --evidence build/tabs.json
python3 scripts/state_delta_acceptance.py --evidence build/delta.json
python3 scripts/schedule_notices_acceptance.py
python3 scripts/storage_management_acceptance.py
python3 scripts/live_monitor_acceptance.py
python3 scripts/cache_scenarios_acceptance.py --binary build/tileflow --evidence build/cache.json
python3 scripts/cache_live_acceptance.py
python3 scripts/recovery_acceptance.py --binary build/tileflow --evidence build/recovery.json
```

用命令行复现一组 LRU 读取和六策略对比。LRU 场景参数依次为 `thrash`、`focus`、`album`、`switching`，对应上表四行。

```bash
./build/tileflow --cache-bench thrash > build/thrash.json
python3 scripts/acceptance.py --binary build/tileflow --benchmark \
  --policies priority,fifo,sjf,srtf,rr,mlfq --repeats 1 --evidence build/six-policies.json
```

更多测试包括 [文件系统与备份](scripts/extension_evidence.py)、[模糊接缝](scripts/seam_acceptance.py) 和 [带控制服务的网页实验](scripts/process_visualization_acceptance.py)。网页实验需要独立配置好的测试站点。

## 实现与源码

| 模块 | 实现 |
| --- | --- |
| [调度器](src/service.cpp) 与 [策略选择](include/tileflow/scheduling.hpp) | 使用 Unix 域套接字派发，每个工作进程最多执行一个图块。主进程用 `waitpid` 回收退出的进程，根据提交状态决定是否重派 |
| [图像处理](src/worker.cpp) | OpenCV 负责解码、运算和编码。高斯模糊多取两像素邻边，只回传中心区域。最终图像按坐标拼接 |
| [文件系统](src/disk.cpp) | 使用 4096 字节块、超级块、inode 表、位图、目录项和直接及间接索引。每个作业在 `/jobs/ID` 下保存原图、`meta.json`、图块和 `final.png` |
| [工作台](web/app.js)、[会话](web/session.js) 与 [时间线](web/trace.js) | 首次拉取完整快照，之后获取变化和执行中的任务。前台活跃时约 400 ms 更新一次，后台间隔约 2.5 秒。JPEG 预览按需加载，下载和逐像素校验使用无损 PNG |
| [LRU 容量对比](web/cache-lab.js) 与 [命令行实验](src/storage_cli.cpp) | 记录每次真实读取前后的块顺序、命中和淘汰。工作台回放测量结果。主服务可通过 `--cache-blocks` 设置缓存格数，默认 64 格 |
| [现场实验](web/control.js) 与 [控制服务](control/helper.py) | 独立执行调度对比、主进程故障注入、整盘备份和恢复，主服务短暂断开时仍可报告进度 |

首次派发前持久化尝试编号和 PID。恢复时按镜像内实际存在的图块文件判断进度，避免重复计算已提交的图块。元数据事务使用有界重做日志。服务异常退出后，请保留原镜像和同目录的 `.tileflow-journal` 文件，供启动时重放。事件流保留最近 4096 条，图块尝试历史随作业保存。测试覆盖 Linux 进程异常退出，未验证物理掉电。

## 历史实验记录

[集成验收](docs/evidence/acceptance.json) · [课程报告](docs/TileFlow%20OS%20Course%20Report.docx) · [答辩幻灯片](docs/TileFlow%20OS%20Defense.pptx)

报告和幻灯片对应早期版本。下列数字来自仓库保存的实验记录，现场结果请以本次运行编号和输入参数为准。

- [服务异常恢复](docs/evidence/recovery.json)中，20 个图块已有 4 个落盘。主进程重启后保留这 4 块，补算 16 块，最终 788,225 个像素与串行计算一致。
- [磁盘、缓存与整盘备份](docs/evidence/storage.json)记录了 12 次经典读取。容量为 0、1、2、4 时分别命中 0、0、5、8 次。离线备份和恢复后的镜像与源镜像 SHA-256 一致。
- [模糊接缝实验](docs/evidence/seams.json)将 1025 × 769 的样例按 256 像素分块。带邻边的结果与整图一致，省略邻边后有 6,233 个像素不同。

![模糊接缝热图展示省略邻边带来的差异](docs/evidence/blur-boundaries.png)

<details>
<summary>查看旧版 FIFO 与优先级调度的 6 轮对照</summary>

[原始记录与输入哈希](web/experiments/scheduling.json)使用一个 3073 × 2049 的普通模糊任务和一个 129 × 97 的高优灰度任务。两种策略交替运行，均使用四个工作进程，关闭演示延时。

| 6 轮中位数（毫秒） | 优先级 | 全局 FIFO |
| --- | ---: | ---: |
| 高优任务等待首次派发 | 128.5 | 8516 |
| 高优任务提交至完成 | 255 | 9016 |
| 普通任务提交至完成 | 9721.5 | 9567.5 |
| 整批任务耗时 | 9721.5 | 9669 |

高优作业在 6 组中均更早获得首次派发。普通作业在 5 组中耗时增加，整批耗时各有 3 组增加和缩短。

</details>

## 依赖与参考

- [cpp-httplib](https://github.com/yhirose/cpp-httplib) 提供 HTTP 传输和 multipart 解析，MIT。固定版本及许可证位于 `third_party/`。
- [nlohmann/json](https://github.com/nlohmann/json) 提供 JSON 读写，MIT。固定版本及许可证位于 `third_party/`。
- [OpenCV](https://github.com/opencv/opencv) 提供图像运算，按实际链接的版本适用其 [许可证](https://opencv.org/license/)。
- [xv6 磁盘结构](https://github.com/mit-pdos/xv6-riscv/blob/riscv/kernel/fs.h) 与 [块分配实现](https://github.com/mit-pdos/xv6-riscv/blob/riscv/kernel/fs.c) 用作文件系统结构参考。[Ray 任务状态](https://docs.ray.io/en/latest/ray-observability/reference/doc/ray.util.state.common.TaskState.html) 用作区分任务与执行尝试的参考。
- 崩溃恢复实现参考了以下资料。[xv6 提交与重放](https://github.com/mit-pdos/xv6-riscv/blob/riscv/kernel/log.c) · [SQLite 原子提交](https://www.sqlite.org/atomiccommit.html) · [Ray 重派实现](https://github.com/ray-project/ray/blob/master/src/ray/core_worker/task_manager.cc)
- 轨迹从浏览器导出后可在 Perfetto UI 中用 Open trace file 打开，按实际 PID 检查执行区间和瞬时事件。[Perfetto 支持的轨迹格式](https://perfetto.dev/docs/getting-started/other-formats)
- 进程泳道、任务色块、队列计数和渐进拼图的布局参考 [Perfetto](https://perfetto.dev/docs/visualization/perfetto-ui#track-event-selections)、[Dask Dashboard](https://docs.dask.org/en/stable/dashboard.html#task-stream)、[bull-board](https://github.com/felixmosh/bull-board) 和 [Leaflet rastercoords](https://commenthol.github.io/leaflet-rastercoords/)。工作台使用原生 CSS、Canvas 和 JavaScript。
- 登录封面和两种演示样例取自同一张内置 ImageGen 图。浏览器按样例类型从 `web/demo-workbench.jpg` 生成两种尺寸的 JPEG 再提交。画面提示词描述了蓝调时刻的雪峰、松林与静水，铜橙和淡紫晚霞倒映在湖面，并要求画面有均匀分布的纹理。
