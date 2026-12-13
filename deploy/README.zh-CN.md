# 网页现场实验部署

管理员在实验台中可以现场对比六种调度策略、强杀主服务、创建整个课程磁盘镜像的备份，并恢复选定备份。普通用户仍只能操作自己的图像任务。

控制服务是独立 Python 进程，固定管理 `tileflow.service` 和配置中的磁盘镜像。浏览器只发送动作、策略选择、轮数、备份编号及恢复确认。控制接口不接受命令、路径、服务名或 PID。主服务通过 Unix socket 为当前标签页的管理员申请一小时控制会话，Caddy 代理时不能申请内部会话。登录和控制凭证仅在当前标签页保存并通过请求头发送，不放进 URL；切换或退出只撤销本页独立持有的凭证。

## 安装到已有服务

以下约定适用于仓库附带的安装脚本：

- 程序 `/opt/tileflow/bin/tileflow` 和网页 `/opt/tileflow/web` 已安装，运行用户为 `tileflow`。
- 系统服务为 `tileflow.service`，后端为 `127.0.0.1:18080`，设置 `Restart=on-failure`。
- 自建文件系统镜像为 `/var/lib/tileflow/disk.img`。
- 使用 Caddy 提供 HTTPS。

先构建并安装本版本的程序及 `web/`，再运行：

```bash
sudo bash deploy/install-web-control.sh --no-start
```

安装脚本将创建共享 socket 组、root 私有配置/备份目录、受信任实验脚本、控制服务与主服务/Caddy 的组权限补充配置。它不会替换磁盘镜像或账户密码。

将 `caddy-control.example` 中的 `encode` 和两个互斥的 `handle` 放入现有 HTTPS 站点，替换原先直接连接主服务的 `reverse_proxy`，保留站点的证书和 HTTP 跳转。`/api/control/*` 必须直接代理 Unix socket，才能在主进程退出时继续报告进度；`/api/control-session` 则继续由主服务验证登录角色。

```bash
sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo systemctl restart tileflow-control.service
sudo systemctl restart tileflow.service
sudo systemctl restart caddy.service
```

新增组权限后须重启一次 Caddy，普通 reload 不会更新已运行进程的补充组。上述操作会使网页短暂不可用，并需要重新登录。

## 网页操作

1. 在课程演示模式（主服务环境变量 `TILEFLOW_DEMO_LOGIN=1`）下，任意设备点击「管理员」卡片即可进入，Alice、Bob 同样无需密码；右上角「切换账户」返回三个选项。登录后展开实验台。未启用演示模式时按原密码方式验证。
2. 在「调度对比」点「开始对比」，默认六种策略各跑一轮。也可展开「调整策略和轮数」选择 2–6 种策略，每种 1–3 轮。运行中显示真实轮次、完成块数、队列及四个 PID；完成后可选择策略与轮次，播放时间线、定位高优到达和首次派发。它使用独立镜像与四个真实 worker，正式图像服务可继续处理自己的任务。LRU 容量对比执行真实读取后，可逐步回放缓存命中、MRU/LRU 次序与淘汰。
3. 在「恢复实验」选择「强杀主服务并恢复」，确认后对固定主进程发送 SIGKILL。进度浮层继续工作；恢复健康后重新登录，查看任务的保留图块、补算图块与中断尝试。
4. 「创建整盘备份」会正常暂停图像服务，取得镜像独占锁、回放日志、复制整盘并校验，然后重新启动服务。
5. 从备份列表选择「恢复此备份」。确认框显示时间、编号和回滚范围；勾选确认后才可提交。恢复前自动保存当前状态，在私有目录创建并校验新镜像，原子替换后启动服务。发生失败时自动尝试回退，恢复前的自动备份也保留在列表中。

备份范围为 `disk.img` 中的图片、图块、任务及文件系统元数据。备份目录、控制操作记录和账户环境配置位于镜像之外，恢复镜像时继续保留。

最多保存 8 份备份，包含恢复前的自动备份；恢复须留出至少一个备份名额及足够磁盘空间。同一时间仅执行一项控制操作。现场调度实验限制为 512 MiB、一个 CPU 核的配额及 64 个任务，可用内存低于 400 MiB 时拒绝启动。

## 运维与验证

```bash
sudo systemctl status tileflow-control tileflow
sudo journalctl -u tileflow-control -n 80 --no-pager
```

配置在 `/etc/tileflow-control/config.json`，仅 root 可读。备份和操作记录在 `/var/lib/tileflow/control`，仅 root 可访问。安装将共同父目录 `/var/lib/tileflow` 设置为 root 所有、`tileflow` 组可写并带 sticky 位；应用可以创建自己的日志文件，不能改名或删除 root 私有目录。helper 对这个共同父目录仅创建一个可写挂载，私有恢复暂存区与镜像处于同一挂载视图；启动时实际探测双向原子改名，避免相同设备号但跨 bind mount 导致恢复失败。

普通本地运行不设置 `TILEFLOW_CONTROL_SOCKET` 时，网页控制服务显示尚未启用，已有图片处理、worker 终止和缓存实验仍可运行。

未开启课程演示模式时，当前网页在每个标签页分别通过密码登录，不使用共享的浏览器快捷授权；旧 Cookie 客户端仍兼容原快捷接口。课程演示模式的账户选择不依赖 helper，也不使用一小时快捷授权。网页源码中没有默认密码填充或真实密码。

`ctest` 包含磁盘、图像、控制接口与失败回退单测。完整端到端脚本必须在独立测试系统服务上运行：

```bash
sudo python3 scripts/control_acceptance.py \
  --url http://127.0.0.1:18084 \
  --socket /run/tileflow-live-control-test/control.sock \
  --service tileflow-live-e2e.service \
  --helper-service tileflow-control-live-e2e.service \
  --evidence /tmp/control-e2e.json
```

该脚本会真正强杀、备份和恢复测试实例，因此要求回环地址、名称含 `test/e2e` 的独立服务，并核对控制服务的目标 unit/PID；它拒绝用于正式服务。
