#!/bin/sh
set -eu

BASE_URL="__LUOSHU_BASE_URL__"
ROOT="${HOME}/.local/share/luoshu-computer"
BIN_DIR="${HOME}/.local/bin"
mkdir -p "$ROOT/versions" "$BIN_DIR"
manifest=$(mktemp "${ROOT}/manifest.XXXXXX")
archive=$(mktemp "${ROOT}/archive.XXXXXX")
signature=$(mktemp "${ROOT}/signature.XXXXXX")
cleanup() { rm -f "$manifest" "$archive" "$signature"; }
trap cleanup EXIT INT TERM
fetch() { curl -fsSL --proto '=https,http' --tlsv1.2 "$1" -o "$2"; }
fetch "${BASE_URL}/computer/manifest.json" "$manifest"
if [ -n "${LUOSHU_RELEASE_KEY:-}" ]; then
  command -v openssl >/dev/null 2>&1 || { echo 'OpenSSL is required to verify the Computer release signature' >&2; exit 1; }
  fetch "${BASE_URL}/computer/manifest.sig" "$signature"
  openssl pkeyutl -verify -pubin -inkey "$LUOSHU_RELEASE_KEY" -rawin -in "$manifest" -sigfile "$signature" >/dev/null || { echo 'Computer release signature verification failed' >&2; exit 1; }
fi
protocol=$(sed -n 's/.*"protocol_version"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\)[[:space:]]*[,}].*/\1/p' "$manifest")
[ "$protocol" = '__LUOSHU_PROTOCOL_VERSION__' ] || { echo 'Unsupported Computer release protocol' >&2; exit 1; }
version=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$manifest")
sha=$(sed -n 's/.*"sha256"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$manifest")
path=$(sed -n 's/.*"path"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$manifest")
[ -n "$version" ] && [ -n "$sha" ] && [ -n "$path" ]
case "$version" in *[!A-Za-z0-9.+_-]*|.*|-*) echo 'Invalid Computer version' >&2; exit 1;; esac
[ "${#sha}" -eq 64 ] || exit 1
case "$sha" in *[!a-f0-9]*) echo 'Invalid Computer digest' >&2; exit 1;; esac
fetch "${BASE_URL}${path}" "$archive"
actual=$(sha256sum "$archive" | awk '{print $1}')
[ "$actual" = "$sha" ] || { echo '洛书设备端下载校验失败' >&2; exit 1; }
version_dir="${ROOT}/versions/${version}"
rm -rf "$version_dir"
mkdir -p "$version_dir"
tar -xzf "$archive" -C "$version_dir"
printf '{"version":"%s","sha256":"%s"}\n' "$version" "$sha" > "$version_dir/.luoshu-release.json"
ln -sfn "$version_dir" "${ROOT}/current"
cat > "${BIN_DIR}/luoshu-computer" <<'LAUNCHER'
#!/bin/sh
set -eu
ROOT="${HOME}/.local/share/luoshu-computer"
rollback="${ROOT}/rollback-version"
attempted="${ROOT}/update-attempted"
if [ "${1:-}" = 'daemon' ]; then
  if [ -f "$rollback" ] && [ -f "$attempted" ]; then
    previous=$(cat "$rollback")
    [ -d "$previous" ] && ln -sfn "$previous" "${ROOT}/current"
    rm -f "$rollback" "$attempted"
  elif [ -f "$rollback" ]; then
    : > "$attempted"
  fi
fi
entry="${ROOT}/current/app/dist/main.js"
exec "${ROOT}/current/runtime/node" "$entry" "$@"
LAUNCHER
chmod 0755 "${BIN_DIR}/luoshu-computer"

# The kernel collector is deliberately installed outside the user-writable
# release tree.  The worker remains the only audit journal owner, while this
# root service only observes the worker cgroups and forwards events over the
# protected Unix socket.
if [ "$(uname -s)" = Linux ]; then
  audit_root_status=skipped
  command -v sudo >/dev/null 2>&1 || { echo 'sudo is required to install the protected root audit collector' >&2; exit 1; }
  command -v systemctl >/dev/null 2>&1 || { echo 'systemd is required to install the protected root audit collector' >&2; exit 1; }
  if [ -t 0 ] || [ -t 1 ] || sudo -n true >/dev/null 2>&1; then
    audit_uid=$(id -u)
    audit_gid=$(id -g)
    audit_unit=$(mktemp "${ROOT}/audit-unit.XXXXXX")
    cat > "$audit_unit" <<UNIT
[Unit]
Description=Luoshu protected development audit collector
After=local-fs.target

[Service]
Type=simple
User=root
Group=${audit_gid}
ExecStart=/usr/local/lib/luoshu-computer/node /usr/local/lib/luoshu-computer/audit-collector-daemon.js /run/luoshu-computer/audit.sock --uid ${audit_uid} --gid ${audit_gid}
Restart=on-failure
RestartSec=2s
RuntimeDirectory=luoshu-computer
RuntimeDirectoryMode=0770
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=true
PrivateDevices=true
NoNewPrivileges=true
RestrictAddressFamilies=AF_UNIX
ReadOnlyPaths=/sys/fs/cgroup /sys/kernel/btf
ReadWritePaths=/run/luoshu-computer
CapabilityBoundingSet=CAP_BPF CAP_PERFMON
AmbientCapabilities=CAP_BPF CAP_PERFMON

[Install]
WantedBy=multi-user.target
UNIT
    sudo install -d -o root -g root -m 0755 /usr/local/lib/luoshu-computer
    sudo install -o root -g root -m 0755 "${version_dir}/runtime/node" /usr/local/lib/luoshu-computer/node
    sudo install -o root -g root -m 0755 "${version_dir}/app/dist/development/audit-collector-daemon.js" /usr/local/lib/luoshu-computer/audit-collector-daemon.js
    sudo install -o root -g root -m 0644 "$audit_unit" /etc/systemd/system/luoshu-computer-audit.service
    sudo systemctl daemon-reload
    sudo systemctl enable --now luoshu-computer-audit.service
    rm -f "$audit_unit"
    audit_root_status=installed
  else
    echo '无法在非交互安装中取得 sudo 凭据，root audit collector 尚未注册。请在终端重新运行此安装脚本，或先执行 sudo -v。' >&2
  fi
fi
echo "洛书设备端 ${version} 已安装。请运行："
echo "  luoshu-computer setup --server '${BASE_URL}' --code '<注册码>' --name '<设备名称>'"
[ "${audit_root_status:-not-linux}" = installed ] && echo 'root audit collector 已注册并启动。' || echo 'root audit collector 未注册。请在交互终端先执行 sudo -v 后重新运行安装脚本。' >&2
