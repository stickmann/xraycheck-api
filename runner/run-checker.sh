#!/bin/sh
# Обёртка над xray-checker. Читает настройки из файла, который пишет панель,
# и перезапускает чекер, когда файл меняется. Так настройки меняются на сайте
# без доступа панели к Docker.
#   CHECKER_ID                         — status или download
#   ${DATA_DIR:-/data}/checker-$CHECKER_ID.env — строки KEY=VALUE:
#     ENABLED=0|1                      — выключенный чекер не запускается
#     PROXY_CHECK_INTERVAL, PROXY_TIMEOUT, PROXY_DOWNLOAD_MIN_SIZE, PROXY_DOWNLOAD_TIMEOUT — числа
#     PROXY_STATUS_CHECK_URL           — http(s)-адрес
#     RUN=<метка времени>              — «проверить сейчас»: любое изменение файла перезапускает
#                                       чекер, а он при старте сразу проверяет все узлы
set -u
SETTINGS="${DATA_DIR:-/data}/checker-${CHECKER_ID:?CHECKER_ID не задан}.env"
NODES="${DATA_DIR:-/data}/nodes.json"
BIN="${XRAY_CHECKER_BIN:-/usr/bin/xray-checker}"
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

enabled() {
  [ -f "$SETTINGS" ] || return 0
  ! grep -qx 'ENABLED=0' "$SETTINGS"
}

# Переносит в окружение только известные ключи с проверенными значениями. Без eval.
load_settings() {
  [ -f "$SETTINGS" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    key=${line%%=*}
    val=${line#*=}
    case "$key" in
      PROXY_CHECK_INTERVAL|PROXY_TIMEOUT|PROXY_DOWNLOAD_MIN_SIZE|PROXY_DOWNLOAD_TIMEOUT)
        case "$val" in ''|*[!0-9]*) continue ;; esac
        export "$key=$val" ;;
      PROXY_STATUS_CHECK_URL)
        case "$val" in http://?*|https://?*) export "$key=$val" ;; esac ;;
    esac
  done < "$SETTINGS"
}

start_child() {
  if ! enabled; then
    echo "run-checker: чекер выключен в настройках сайта"
    child=""
    return
  fi
  (
    load_settings
    echo "run-checker: запуск, интервал ${PROXY_CHECK_INTERVAL:-?} с, таймаут ${PROXY_TIMEOUT:-?} с"
    exec "$BIN"
  ) &
  child=$!
}

# список узлов пишет панель, когда загрузит подписку; без него чекер не запустится
if [ ! -s "$NODES" ]; then
  echo "run-checker: жду список узлов — задайте ссылку на подписку на сайте"
  while [ ! -s "$NODES" ]; do
    sleep 5 &
    wait $!
  done
fi

current=$(fingerprint)
start_child
while :; do
  sleep 5 &
  wait $!
  if [ -n "$child" ] && ! kill -0 "$child" 2>/dev/null; then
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
