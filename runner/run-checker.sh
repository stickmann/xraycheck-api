#!/bin/sh
# Обёртка над xray-checker: берёт интервал проверок из файла, который пишет панель,
# и перезапускает чекер, когда интервал меняется. Так интервал настраивается на сайте
# без доступа панели к Docker.
#   CHECKER_ID   — status или download
#   /data/checker-$CHECKER_ID.env — строки вида PROXY_CHECK_INTERVAL=1800
set -u
SETTINGS="${DATA_DIR:-/data}/checker-${CHECKER_ID:?CHECKER_ID не задан}.env"
child=""

stop_child() {
  if [ -n "$child" ] && kill -0 "$child" 2>/dev/null; then
    kill -TERM "$child" 2>/dev/null
    wait "$child" 2>/dev/null
  fi
  child=""
}
trap 'stop_child; exit 0' TERM INT

fingerprint() { cat "$SETTINGS" 2>/dev/null; }

start_child() {
  (
    # из файла берём только разрешённые переменные
    if [ -f "$SETTINGS" ]; then
      v=$(sed -n 's/^PROXY_CHECK_INTERVAL=\([0-9][0-9]*\)$/\1/p' "$SETTINGS" | tail -n 1)
      [ -n "$v" ] && export PROXY_CHECK_INTERVAL="$v"
    fi
    echo "run-checker: запуск, интервал проверок ${PROXY_CHECK_INTERVAL:-по умолчанию} с"
    exec "${XRAY_CHECKER_BIN:-/usr/bin/xray-checker}"
  ) &
  child=$!
}

current=$(fingerprint)
start_child
while :; do
  sleep 10 &
  wait $!
  if ! kill -0 "$child" 2>/dev/null; then
    wait "$child"
    code=$?
    echo "run-checker: чекер завершился с кодом $code"
    exit "$code"
  fi
  next=$(fingerprint)
  if [ "$next" != "$current" ]; then
    echo "run-checker: настройки изменились, перезапуск"
    current=$next
    stop_child
    start_child
  fi
done
