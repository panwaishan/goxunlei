#!/usr/bin/env bash
# GoXunlei - 启动脚本
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# 运行时数据目录（打包安装时安装目录只读，数据放在 XDG 数据目录）
: "${XUNLEI_HOME:=${XDG_DATA_HOME:-$HOME/.local/share}/goxunlei}"
export XUNLEI_HOME
mkdir -p "$XUNLEI_HOME/data" "$XUNLEI_HOME/logs"

PORT="$(grep -o '"port"[^,}]*' "$XUNLEI_HOME/data/config.json" 2>/dev/null | grep -o '[0-9]\+' | head -1)"
PORT="${PORT:-23456}"
URL="http://127.0.0.1:${PORT}/"

is_running() {
  curl -s -m 2 "${URL}api/status" 2>/dev/null | grep -q '"kernelReady"'
}

if ! is_running; then
  export LD_LIBRARY_PATH="$DIR/runtime:$DIR/runtime/syslibs/usr/lib:$DIR/runtime/syslibs/lib:${LD_LIBRARY_PATH:-}"
  nohup env ELECTRON_RUN_AS_NODE=1 "$DIR/runtime/thunder" "$DIR/app/daemon.js" >>"$XUNLEI_HOME/logs/daemon.log" 2>&1 &
  echo $! > "$XUNLEI_HOME/logs/daemon.pid"
  echo "正在启动下载引擎…"
  for _ in $(seq 1 60); do
    if curl -s -m 1 "${URL}api/status" 2>/dev/null | grep -q '"ok":true'; then
      break
    fi
    sleep 0.5
  done
  if ! is_running; then
    echo "启动失败，请查看日志: $XUNLEI_HOME/logs/daemon.log"
    exit 1
  fi
  echo "下载引擎已启动 (pid $(cat "$XUNLEI_HOME/logs/daemon.pid" 2>/dev/null))"
else
  echo "下载引擎已在运行"
fi

# 打开管理界面
if command -v xdg-open >/dev/null 2>&1; then
  xdg-open "$URL" >/dev/null 2>&1 &
fi
echo "管理界面: $URL"