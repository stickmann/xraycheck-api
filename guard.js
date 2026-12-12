// Защита от подбора пароля: после N разных неверных паролей с одного IP — бан.
// Один и тот же неверный пароль считается один раз: браузер с устаревшим паролем
// шлёт его в нескольких запросах подряд, это не подбор.
import crypto from 'node:crypto';
import net from 'node:net';

export function createGuard({ maxFails = 3, banSec = 7200, maxEntries = 10000, now = () => Date.now() / 1000 } = {}) {
  const entries = new Map(); // ip → { fails: Set<хеш>, first, bannedUntil }

  function get(ip) {
    const e = entries.get(ip);
    if (!e) return null;
    const t = now();
    // неудачи забываются через banSec после первой, бан — когда истёк
    if (e.bannedUntil ? e.bannedUntil <= t : e.first + banSec <= t) {
      entries.delete(ip);
      return null;
    }
    return e;
  }

  return {
    // сколько секунд ещё длится бан (0 — не забанен)
    bannedFor(ip) {
      const e = get(ip);
      return e?.bannedUntil ? Math.ceil(e.bannedUntil - now()) : 0;
    },
    // неверный пароль; возвращает true, если IP только что забанен
    fail(ip, credential) {
      let e = get(ip);
      if (!e) {
        if (entries.size >= maxEntries) this.sweep();
        if (entries.size >= maxEntries) entries.delete(entries.keys().next().value);
        e = { fails: new Set(), first: now(), bannedUntil: 0 };
        entries.set(ip, e);
      }
      if (e.bannedUntil) return false;
      e.fails.add(crypto.createHash('sha256').update(String(credential)).digest('hex'));
      if (e.fails.size >= maxFails) {
        e.bannedUntil = now() + banSec;
        e.fails.clear();
        return true;
      }
      return false;
    },
    success(ip) {
      if (!entries.get(ip)?.bannedUntil) entries.delete(ip);
    },
    sweep() {
      for (const ip of [...entries.keys()]) get(ip);
    },
    size: () => entries.size,
  };
}

// IP посетителя. За Caddy — из X-Real-IP (Caddy ставит его сам и затирает присланный
// клиентом). Без Caddy (SSH-туннель) — адрес соединения.
export function clientIp(req) {
  const real = String(req.headers['x-real-ip'] || '').trim();
  const ip = net.isIP(real) ? real : req.socket.remoteAddress || '';
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}
