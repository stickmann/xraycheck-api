#!/bin/sh
# Обёртка над xray-checker. Читает настройки из файла, который пишет панель,
# и перезапускает чекер, когда файл меняется. Так настройки меняются на сайте
# без доступа панели к Docker.
#   CHECKER_ID                         — status или download
#   ${DATA_DIR:-/data}/checker-$CHECKER_ID.env — строки KEY=VALUE:
#     ENABLED=0|1                      — выключенный чекер не запускается
#     PROXY_CHECK_INTERVAL, PROXY_TIMEOUT, PROXY_DOWNLOAD_MIN_SIZE, PROXY_DOWNLOAD_TIMEOUT — числа
#     URL_1 … URL_4                    — адреса проверки доступности: по процессу xray-checker
#                                       на каждый; процесс N слушает METRICS_PORT+N-1
#     RUN=<метка времени>              — «проверить сейчас»: любое изменение файла перезапускает
#                                       чекер, а он при старте сразу проверяет все узлы
# Каждый процесс работает в своей папке ${RUN_DIR:-/app}/run-N (там его конфиг Xray),
# geo-файлы общие: ${RUN_DIR:-/app}/geo. Первый процесс скачивает их, остальные ждут.
set -u
set -f  # без подстановки шаблонов: в адресах бывают * и ?
SETTINGS="${DATA_DIR:-/data}/checker-${CHECKER_ID:?CHECKER_ID не задан}.env"
NODES="${DATA_DIR:-/data}/nodes.json"
BIN="${XRAY_CHECKER_BIN:-/usr/bin/xray-checker}"
RUN_DIR="${RUN_DIR:-/app}"
BASE_PORT="${METRICS_PORT:-2112}"
BASE_XRAY="${XRAY_START_PORT:-10000}"
MAX_URLS=4
children=""

stop_children() {
  for pid in $children; do kill -TERM "$pid" 2>/dev/null; done
  for pid in $children; do wait "$pid" 2>/dev/null; done
  children=""
}
trap 'stop_children; exit 0' TERM INT

fingerprint() { cat "$SETTINGS" 2>/dev/null; }

enabled() {
  [ -f "$SETTINGS" ] || return 0
  ! grep -qx 'ENABLED=0' "$SETTINGS"
}

valid_url() { case "$1" in http://?*|https://?*) return 0 ;; esac; return 1; }

# Значение ключа из файла настроек (первое вхождение), без eval.
setting() {
  [ -f "$SETTINGS" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in "$1="*) printf '%s' "${line#*=}"; return 0 ;; esac
  done < "$SETTINGS"
}

# Переносит в окружение только известные числовые ключи. Без eval.
load_settings() {
  [ -f "$SETTINGS" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    key=${line%%=*}
    val=${line#*=}
    case "$key" in
      PROXY_CHECK_INTERVAL|PROXY_TIMEOUT|PROXY_DOWNLOAD_MIN_SIZE|PROXY_DOWNLOAD_TIMEOUT)
        case "$val" in ''|*[!0-9]*) continue ;; esac
        export "$key=$val" ;;
    esac
  done < "$SETTINGS"
}

# start_one N [адрес]
start_one() {
  n=$1
  url=${2:-}
  dir="$RUN_DIR/run-$n"
  mkdir -p "$dir" "$RUN_DIR/geo"
  [ -e "$dir/geo" ] || ln -s "$RUN_DIR/geo" "$dir/geo"
  rm -f "$dir/xray_config.json"
  (
    cd "$dir" || exit 1
    load_settings
    export METRICS_PORT=$((BASE_PORT + n - 1))
    export XRAY_START_PORT=$((BASE_XRAY + (n - 1) * 1000))
    [ -n "$url" ] && export PROXY_STATUS_CHECK_URL="$url"
    echo "run-checker: запуск #$n${url:+ ($url)}, порт $METRICS_PORT, интервал ${PROXY_CHECK_INTERVAL:-?} с, таймаут ${PROXY_TIMEOUT:-?} с"
    exec "$BIN"
  ) &
  children="$children $!"
}

# Ждёт, пока первый процесс скачает geo-файлы и запишет конфиг Xray (до 2 минут).
wait_first() {
  i=0
  while [ $i -lt 120 ] && [ ! -s "$RUN_DIR/run-1/xray_config.json" ]; do
    for pid in $children; do kill -0 "$pid" 2>/dev/null || return 0; done
    sleep 1 &
    wait $!
    i=$((i + 1))
  done
}

start_children() {
  if ! enabled; then
    echo "run-checker: чекер выключен в настройках сайта"
    return
  fi
  urls=""
  n=1
  while [ $n -le $MAX_URLS ]; do
    u=$(setting "URL_$n")
    if [ -n "$u" ]; then
      if valid_url "$u"; then urls="$urls $u"; else echo "run-checker: пропускаю неверный адрес URL_$n"; fi
    fi
    n=$((n + 1))
  done
  if [ -z "$urls" ]; then
    start_one 1
    return
  fi
  n=1
  for u in $urls; do
    start_one "$n" "$u"
    [ $n -eq 1 ] && wait_first
    n=$((n + 1))
  done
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
start_children
while :; do
  sleep 5 &
  wait $!
  for pid in $children; do
    if ! kill -0 "$pid" 2>/dev/null; then
      wait "$pid"
      code=$?
      echo "run-checker: процесс чекера завершился с кодом $code, перезапускаю контейнер"
      stop_children
      exit "$code"
    fi
  done
  next=$(fingerprint)
  if [ "$next" != "$current" ]; then
    echo "run-checker: настройки изменились, перезапуск"
    current=$next
    stop_children
    start_children
  fi
done
