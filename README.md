# xraycheck-web

Панель для [xray-checker](https://github.com/kutovoys/xray-checker): показывает, какие узлы VPN работают, и позволяет выбрать, какие узлы проверять.

## Как это устроено

```
подписка Remnawave ──► web (панель) ──► /data/nodes.txt ──► checker-status    (generate_204, каждые 2 мин)
                          ▲                                  checker-download  (скачивание 1 МБ, каждые 30 мин)
                          └──────── результаты по API ◄──────────┘
```

- Панель раз в 10 минут забирает подписку и показывает все узлы.
- Отмеченные в настройках узлы панель записывает в `/data/nodes.txt`. Оба чекера читают этот файл (`SUBSCRIPTION_URL=file:///data/nodes.txt`) и перечитывают его каждые 30 секунд. Когда список меняется, чекер перезапускает Xray и сразу проверяет узлы заново.
- Результаты панель берёт из API чекеров и сводит в одну таблицу.
- Новые узлы из подписки по умолчанию сразу попадают в проверку. Это можно выключить в настройках.

## Доступ

Панель не открыта в интернет: compose публикует её только на `127.0.0.1:8080` сервера. Чекеры наружу не публикуются совсем. Заходить через SSH-туннель:

```bash
ssh -N -L 8080:127.0.0.1:8080 root@<IP сервера>
```

После этого открыть `http://localhost:8080`. Логин `admin` (или `WEB_USER`), пароль `WEB_PASSWORD` из `.env`.

## Установка

Нужен Docker с compose.

```bash
git clone https://github.com/stickmann/xraycheck-api /opt/xraycheck
cd /opt/xraycheck
cp .env.example .env
nano .env        # SUBSCRIPTION_URL, WEB_PASSWORD, CHECKER_PASS
docker compose up -d --build
```

Пароли можно сгенерировать так: `openssl rand -base64 18`.

При первом запуске проверяются все узлы из подписки.

### Требования к серверу

- Сервер должен открывать подписку (`SUBSCRIPTION_URL`).
- **xray-checker перед каждым циклом проверок запрашивает `https://api.ipify.org`**, даже в режимах `status` и `download`. Если ipify недоступен, проверки молча не идут: в таблице будет «ожидает проверки». Проверить: `curl -s https://api.ipify.org`.
- Не ставьте панель на сервер, через который идут ссылки подписки: чекер будет подключаться сам к себе и не увидит недоступность извне.

## Обслуживание

Обновить панель и чекеры:

```bash
cd /opt/xraycheck && git pull && docker compose pull && docker compose up -d --build
```

Логи:

```bash
docker compose logs -f --tail 50
```

Настройки (выбранные узлы) и последняя копия подписки хранятся в томе `data` и переживают обновления.

## Настройки

| Переменная | Где | Что делает |
|---|---|---|
| `SUBSCRIPTION_URL` | `.env` | подписка служебного пользователя |
| `WEB_PASSWORD`, `WEB_USER` | `.env` | вход в панель |
| `CHECKER_PASS` | `.env` | внутренний пароль API чекеров |
| `SUBSCRIPTION_REFRESH` | compose | как часто панель обновляет подписку, с (600) |
| `PROXY_CHECK_INTERVAL` | compose | интервал проверок у каждого чекера |
| `PROXY_DOWNLOAD_MIN_SIZE` | compose | сколько байт должно скачаться за `PROXY_DOWNLOAD_TIMEOUT`, чтобы узел считался рабочим |

## Разработка

Зависимостей нет, нужен Node.js 22.

```bash
npm test
```

```bash
SUBSCRIPTION_URL=... DATA_DIR=./data CHECKERS=status=http://127.0.0.1:2112 CHECKER_PASS=... node server.js
```
