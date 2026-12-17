// Rate limits and PIN lockouts.
//
// With both Upstash variables set, counters live in their own keys
// (family-santa:rl:* and family-santa:lock:*), not in family-santa:db.
// Otherwise they live in this process and reset when it does.

const CREATE_LIMIT = 5;
const CREATE_WINDOW_SEC = 60 * 60;
const LOOKUP_LIMIT = 20;
const LOOKUP_WINDOW_SEC = 15 * 60;
const LOCK_FAILS = 5;
const LOCK_SEC = 5 * 60;
const FAIL_WINDOW_SEC = 24 * 60 * 60;

export function clientIp(req) {
  const raw = req?.headers?.['x-forwarded-for'];
  const header = Array.isArray(raw) ? raw.join(',') : raw;
  if (typeof header === 'string') {
    const first = header.split(',')[0].trim();
    if (first) return first;
  }
  const fallback = req?.socket?.remoteAddress;
  return fallback || 'local';
}

function safeId(id) {
  const s = String(id || '').replace(/[^a-zA-Z0-9:._-]/g, '').slice(0, 80);
  return s || 'unknown';
}

function memoryBackend() {
  const keys = new Map();
  function live(key) {
    const entry = keys.get(key);
    if (!entry) return null;
    if (entry.expiresAt && entry.expiresAt <= Date.now()) {
      keys.delete(key);
      return null;
    }
    return entry;
  }
  return {
    kind: 'memory',
    async incr(key, windowSec) {
      let entry = live(key);
      if (!entry) {
        entry = { value: 0, expiresAt: windowSec > 0 ? Date.now() + windowSec * 1000 : 0 };
        keys.set(key, entry);
      }
      entry.value += 1;
      return entry.value;
    },
    async expire(key, sec) {
      const entry = live(key);
      if (!entry) return 0;
      entry.expiresAt = Date.now() + sec * 1000;
      return 1;
    },
    async get(key) {
      const entry = live(key);
      return entry ? String(entry.value) : null;
    },
    async ttl(key) {
      const entry = live(key);
      if (!entry) return -2;
      if (!entry.expiresAt) return -1;
      return Math.max(0, Math.ceil((entry.expiresAt - Date.now()) / 1000));
    },
    async del(key) {
      return keys.delete(key) ? 1 : 0;
    },
  };
}

function upstashBackend(url, token) {
  async function command(args) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(args),
      });
    } catch (err) {
      const why = err?.cause?.code || err?.message || 'network error';
      throw new Error(`Upstash request failed (${why}). Check UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.`);
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.error) {
      throw new Error(
        `Upstash ${res.status}: ${body.error || 'request failed'}. Check UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.`,
      );
    }
    return body.result;
  }
  return {
    kind: 'upstash redis',
    async incr(key, windowSec) {
      const n = Number(await command(['INCR', key]));
      if (n === 1 && windowSec > 0) await command(['EXPIRE', key, windowSec]);
      return n;
    },
    async expire(key, sec) {
      return command(['EXPIRE', key, sec]);
    },
    async get(key) {
      const value = await command(['GET', key]);
      return value == null ? null : String(value);
    },
    async ttl(key) {
      return Number(await command(['TTL', key]));
    },
    async del(key) {
      return command(['DEL', key]);
    },
  };
}

export function createLimits({ upstashUrl = '', upstashToken = '' } = {}) {
  const url = String(upstashUrl || '').trim().replace(/\/+$/, '');
  const token = String(upstashToken || '').trim();
  const backend = url && token ? upstashBackend(url, token) : memoryBackend();

  async function allow(bucket, id, limit, windowSec) {
    const n = await backend.incr(`family-santa:rl:${bucket}:${safeId(id)}`, windowSec);
    return n <= limit;
  }

  return {
    kind: backend.kind,
    allowCreate(ip) {
      return allow('create', ip, CREATE_LIMIT, CREATE_WINDOW_SEC);
    },
    allowLookup(ip) {
      return allow('lookup', ip, LOOKUP_LIMIT, LOOKUP_WINDOW_SEC);
    },
    async pinLock(memberId) {
      const key = `family-santa:lock:${safeId(memberId)}`;
      const fails = Number(await backend.get(key)) || 0;
      if (fails < LOCK_FAILS) return null;
      let ttl = await backend.ttl(key);
      if (!(ttl > 0)) {
        await backend.expire(key, LOCK_SEC);
        ttl = LOCK_SEC;
      }
      return { mins: Math.max(1, Math.ceil(ttl / 60)) };
    },
    async recordPinFail(memberId) {
      const key = `family-santa:lock:${safeId(memberId)}`;
      const n = await backend.incr(key, FAIL_WINDOW_SEC);
      if (n >= LOCK_FAILS) await backend.expire(key, LOCK_SEC);
      return n;
    },
    clearPin(memberId) {
      return backend.del(`family-santa:lock:${safeId(memberId)}`);
    },
  };
}
