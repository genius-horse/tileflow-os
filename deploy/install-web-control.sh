#!/bin/bash
# Add the web control helper to an existing /opt/tileflow + systemd deployment.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
    printf '请使用 sudo 运行本安装脚本。\n' >&2
    exit 1
fi
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
source_dir=$(CDPATH= cd -- "$script_dir/.." && pwd)
start_services=1
if [ "${1:-}" = --no-start ]; then
    start_services=0
    shift
fi
if [ "$#" -ne 0 ]; then
    printf '用法：sudo bash deploy/install-web-control.sh [--no-start]\n' >&2
    exit 2
fi

id tileflow >/dev/null
test -x /opt/tileflow/bin/tileflow
test -f /var/lib/tileflow/disk.img
test -f "$source_dir/control/helper.py"
test -f "$source_dir/control/tileflow-control.service"

if ! getent group tileflow-control >/dev/null; then
    groupadd --system tileflow-control
fi
usermod -aG tileflow-control tileflow
if id caddy >/dev/null 2>&1; then
    usermod -aG tileflow-control caddy
fi

install -d -m 755 /opt/tileflow/control /opt/tileflow/scripts
install -o root -g root -m 644 "$source_dir/control/helper.py" /opt/tileflow/control/helper.py
for script in acceptance.py recovery_acceptance.py extension_evidence.py seam_acceptance.py; do
    install -o root -g root -m 644 "$source_dir/scripts/$script" "/opt/tileflow/scripts/$script"
done
install -d -o root -g root -m 700 /etc/tileflow-control
# Keep the existing image path. A root-owned sticky parent permits the app's
# journal writes while preventing it from renaming root-private child folders.
chown root:tileflow /var/lib/tileflow
chmod 1770 /var/lib/tileflow
install -d -o root -g root -m 700 /var/lib/tileflow/control
install -d -o root -g root -m 751 /var/lib/tileflow/experiments

if [ -f /etc/tileflow-control/config.json ]; then
    cp -a /etc/tileflow-control/config.json /etc/tileflow-control/config.json.before-install
fi
python3 - <<'PY'
import json
import os
from pathlib import Path
import pwd

config = {
    "socket_path": "/run/tileflow-control/control.sock",
    "socket_group": "tileflow-control",
    "allowed_session_uid": pwd.getpwnam("tileflow").pw_uid,
    "service_name": "tileflow.service",
    "image_path": "/var/lib/tileflow/disk.img",
    "binary_path": "/opt/tileflow/bin/tileflow",
    "web_path": "/opt/tileflow/web",
    "scripts_dir": "/opt/tileflow/scripts",
    "data_dir": "/var/lib/tileflow/control",
    "workspace_dir": "/var/lib/tileflow/experiments",
    "service_user": "tileflow",
    "health_url": "http://127.0.0.1:18080/api/health",
}
target = Path("/etc/tileflow-control/config.json")
fd = os.open(str(target) + ".new", os.O_CREAT | os.O_TRUNC | os.O_WRONLY, 0o600)
with os.fdopen(fd, "w") as output:
    json.dump(config, output, indent=2)
    output.write("\n")
    output.flush()
    os.fsync(output.fileno())
os.chmod(str(target) + ".new", 0o600)
os.replace(str(target) + ".new", target)
PY

install -m 644 "$source_dir/control/tileflow-control.service" /etc/systemd/system/tileflow-control.service
install -d -m 755 /etc/systemd/system/tileflow.service.d
cat > /etc/systemd/system/tileflow.service.d/web-control.conf <<'UNIT'
[Service]
Environment=TILEFLOW_CONTROL_SOCKET=/run/tileflow-control/control.sock
SupplementaryGroups=tileflow-control
UNIT
if id caddy >/dev/null 2>&1; then
    install -d -m 755 /etc/systemd/system/caddy.service.d
    cat > /etc/systemd/system/caddy.service.d/tileflow-control.conf <<'UNIT'
[Service]
SupplementaryGroups=tileflow-control
UNIT
fi
systemctl daemon-reload
systemctl enable tileflow-control.service
if [ "$start_services" -eq 1 ]; then
    systemctl restart tileflow-control.service
    systemctl restart tileflow.service
    printf '控制服务已启动。配置并验证 Caddy 代理后，重启 Caddy 使共享组权限生效。\n'
else
    printf '配置已安装，尚未启动或重启服务。\n'
fi
