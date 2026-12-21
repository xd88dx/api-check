#!/bin/sh
set -e
# 以 root 启动时把数据卷属主交给 node 用户再降权；已是非 root 时直接执行
if [ "$(id -u)" = "0" ]; then
  mkdir -p "${DATA_DIR:-/app/data}"
  chown -R node:node "${DATA_DIR:-/app/data}"
  exec su-exec node "$@"
fi
exec "$@"
