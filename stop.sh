#!/usr/bin/env bash
# GoXunlei - 停止脚本
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
: "${XUNLEI_HOME:=${XDG_DATA_HOME:-$HOME/.local/share}/goxunlei}"
PIDFILE="$XUNLEI_HOME/logs/daemon.pid"

kill_daemon() {
  local pid="$1"
  [ -z "$pid" ] && return
  if kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null
    for _ in $(seq 1 20); do
      kill -0 "$pid" 2>/dev/null || return 0
      sleep 0.2
    done
    kill -9 "$pid" 2>/dev/null
  fi
}

if [ -f "$PIDFILE" ]; then
  kill_daemon "$(cat "$PIDFILE" 2>/dev/null)"
  rm -f "$PIDFILE"
  echo "下载引擎已停止"
else
  # 兜底：按命令行匹配
  PIDS="$(pgrep -f "daemon.js" 2>/dev/null)"
  if [ -n "$PIDS" ]; then
    for p in $PIDS; do kill_daemon "$p"; done
    echo "下载引擎已停止"
  else
    echo "下载引擎未在运行"
  fi
fi