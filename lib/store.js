// Tiny persistence layer. The whole family database is one JSON document:
// a family of 20 with 50 wishes each is still only a few hundred KB.
//
// Adapters:
//   - file    (default) writes DATA_DIR/family-santa.json atomically
//   - upstash (set UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN) for
//              free hosts whose disks get wiped on restart
//   - memory  for tests

import fs from 'node:fs/promises';
import path from 'node:path';

export const emptyDb = () => ({
  version: 1,
  families: {},
  members: {},
  items: {},
  claims: {},
  sessions: {},
  activity: [],
});

function fileAdapter(dataDir) {
  const file = path.resolve(dataDir, 'family-santa.json');
  return {
    kind: `file (${file})`,
    async load() {
      try {
        return JSON.parse(await fs.readFile(file, 'utf8'));
      } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw err;
      }
    },
    async save(json) {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, json);
      await fs.rename(tmp, file);
    },
  };
}

const DB_KEY = 'family-santa:db';
const BACKUP_KEY = 'family-santa:db:backup-20261216';
// Families created only on the in-memory fallback. They are not part of the
// shared workshop and must never be written into it.
const TEST_FAMILY_CODES = new Set(['PINECONE-GGLX4X', 'TOFFEE-6NTJ7A', 'FROSTY-ZTWFLU']);

function rawText(raw) {
  if (raw == null) return null;
  return typeof raw === 'string' ? raw : JSON.stringify(raw);
}

function dropTestFamilies(data) {
  const dropIds = new Set();
  for (const [id, family] of Object.entries(data.families || {})) {
    if (family && TEST_FAMILY_CODES.has(family.code)) dropIds.add(id);
  }
  if (dropIds.size === 0) return;
  for (const id of dropIds) delete data.families[id];
  for (const bucket of ['members', 'items', 'claims']) {
    for (const [id, row] of Object.entries(data[bucket] || {})) {
      if (dropIds.has(row?.familyId)) delete data[bucket][id];
    }
  }
  if (Array.isArray(data.activity)) {
    data.activity = data.activity.filter((row) => !dropIds.has(row?.familyId));
  }
}

function upstashAdapter(url, token, key = DB_KEY) {
  let protectedFamilyIds = new Set();
  let backup = false;
  async function command(args) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(args),
        signal: AbortSignal.timeout(8000),
      });
    } catch (err) {
      const why = err?.cause?.code || err?.message || 'network error';
      throw new Error(
        `Upstash request failed (${why}). Check UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.`,
      );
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
    get backup() {
      return backup;
    },
    protect(ids) {
      protectedFamilyIds = new Set(ids);
    },
    async load() {
      // Read first, and copy that exact value to the backup key, before any
      // write to the live key. A missing backup is the only reason to SET,
      // and that SET never targets the live key.
      const raw = await command(['GET', key]);
      const existingBackup = await command(['GET', BACKUP_KEY]);
      const text = rawText(raw);
      if (existingBackup == null && text != null) {
        await command(['SET', BACKUP_KEY, text]);
        backup = true;
      } else if (existingBackup != null) {
        backup = true;
      }
      return text ? JSON.parse(text) : null;
    },
    async save(json) {
      let next;
      try {
        next = JSON.parse(json);
      } catch {
        const err = new Error('Refusing to write a workshop document that is not JSON.');
        err.refused = true;
        throw err;
      }
      for (const id of protectedFamilyIds) {
        if (!next.families?.[id]) {
          const err = new Error('Refusing to replace the shared workshop with a copy that drops a saved family.');
          err.refused = true;
          throw err;
        }
      }
      await command(['SET', key, json]);
    },
  };
}

function memoryAdapter() {
  let saved = null;
  return {
    kind: 'memory',
    async load() { return saved ? JSON.parse(saved) : null; },
    async save(json) { saved = json; },
  };
}

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

const SHARED_UPSTASH_HOST = 'singular-loon-181370.upstash.io';

export function upstashHostMatches(url) {
  try {
    return new URL(url).host === SHARED_UPSTASH_HOST;
  } catch {
    return false;
  }
}

export async function createStore({
  dataDir = './data',
  upstashUrl,
  upstashToken,
  memory = false,
  readOnly = false,
  debounceMs = 150,
} = {}) {
  const url = trimmed(upstashUrl);
  const token = trimmed(upstashToken);
  // One variable without the other used to fall through to the JSON file.
  // On an ephemeral host that looks like a successful deploy and then loses
  // every wish on the next restart.
  if (!memory && ((url && !token) || (!url && token))) {
    throw new Error(
      'Set both UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN, or leave both unset to keep the local JSON file. Refusing to start with only one of them set.',
    );
  }

  const writable = !readOnly;
  const adapter = !writable || memory
    ? memoryAdapter()
    : url
      ? upstashAdapter(url.replace(/\/+$/, ''), token)
      : fileAdapter(dataDir);

  const data = { ...emptyDb(), ...((await adapter.load()) || {}) };
  // Test families live only in the memory fallback. Drop them from this
  // process without writing, so a later save cannot put them into Redis.
  dropTestFamilies(data);
  adapter.protect?.(Object.keys(data.families || {}));

  let timer = null;
  let dirty = false;
  let writing = Promise.resolve();

  function flush() {
    clearTimeout(timer);
    timer = null;
    if (!dirty || !writable) return writing;
    dirty = false;
    const snapshot = JSON.stringify(data);
    let refused = null;
    writing = writing
      .then(() => adapter.save(snapshot))
      .catch((err) => {
        if (err.refused) {
          dirty = false;
          refused = err;
          return;
        }
        console.error('[store] save failed, will retry on next change:', err.message);
        dirty = true;
      });
    return writing.then(() => {
      if (refused) throw refused;
    });
  }

  const storage = adapter.kind === 'upstash redis' ? 'upstash' : adapter.kind === 'memory' ? 'memory' : 'file';

  return {
    kind: adapter.kind,
    storage,
    writable,
    backup: adapter.backup === true,
    sharedHost: Boolean(url) && upstashHostMatches(url),
    data,
    save() {
      if (!writable) return;
      dirty = true;
      if (!timer) timer = setTimeout(flush, debounceMs);
    },
    flush,
  };
}
