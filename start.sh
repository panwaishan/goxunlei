#!/usr/bin/env bash
# 迅雷下载台 - 启动脚本
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="$(grep -o '"port"[^,}]*' "$DIR/data/config.json" 2>/dev/null | grep -o '[0-9]\+' | head -1)"
PORT="${PORT:-23456}"
URL="http://127.0.0.1:${PORT}/"

is_running() {
  curl -s -m 2 "${URL}api/status" 2>/dev/null | grep -q '"kernelReady"'
}

if ! is_running; then
  mkdir -p "$DIR/logs"
  export LD_LIBRARY_PATH="$DIR/runtime:$DIR/runtime/syslibs/usr/lib:$DIR/runtime/syslibs/lib:${LD_LIBRARY_PATH:-}"
  nohup env ELECTRON_RUN_AS_NODE=1 "$DIR/runtime/thunder" "$DIR/app/daemon.js" >>"$DIR/logs/daemon.log" 2>&1 &
  echo $! > "$DIR/logs/daemon.pid"
  echo "正在启动下载引擎…"
  for _ in $(seq 1 60); do
    if curl -s -m 1 "${URL}api/status" 2>/dev/null | grep -q '"ok":true'; then
      break
    fi
    sleep 0.5
  done
  if ! is_running; then
    echo "启动失败，请查看日志: $DIR/logs/daemon.log"
    exit 1
  fi
  echo "下载引擎已启动 (pid $(cat "$DIR/logs/daemon.pid" 2>/dev/null))"
else
  echo "下载引擎已在运行"
fi

# 打开管理界面
if command -v xdg-open >/dev/null 2>&1; then
  xdg-open "$URL" >/dev/null 2>&1 &
fi
echo "管理界面: $URL"