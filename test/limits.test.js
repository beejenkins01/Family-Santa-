import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from '../lib/store.js';
import { createApp } from '../lib/app.js';
import { createLimits, clientIp } from '../lib/limits.js';
import { hashPin } from '../lib/auth.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'test-token';

function call(base, method, pathname, { body, ip } = {}) {
  const url = new URL(pathname, base);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method,
        headers: {
          ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(JSON.stringify(body)) } : {}),
          ...(ip ? { 'x-forwarded-for': ip } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            parsed = null;
          }
          resolve({ status: res.statusCode, body: parsed });
        });
      },
    );
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        base: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

async function appServer(limits) {
  const store = await createStore({ memory: true });
  return listen(createApp({ store, limits, secureCookies: false }));
}

test('client ip is the first forwarded entry, otherwise the socket', () => {
  assert.equal(
    clientIp({ headers: { 'x-forwarded-for': ' 203.0.113.4, 10.0.0.1 ' }, socket: { remoteAddress: '127.0.0.1' } }),
    '203.0.113.4',
  );
  assert.equal(
    clientIp({ headers: { 'x-forwarded-for': ' , 10.0.0.1' }, socket: { remoteAddress: '127.0.0.1' } }),
    '127.0.0.1',
  );
  assert.equal(clientIp({ headers: {}, socket: { remoteAddress: '::1' } }), '::1');
});

test('an existing WORD-1234 code and its PIN still sign in', async () => {
  const store = await createStore({ memory: true });
  const { salt, hash } = hashPin('1225');
  store.data.families.old = {
    id: 'old',
    code: 'JINGLE-4821',
    name: 'Old Workshop',
    createdAt: 1,
    organizerIds: ['ada'],
  };
  store.data.members.ada = {
    id: 'ada',
    familyId: 'old',
    name: 'Ada',
    color: 'pine',
    managed: false,
    createdAt: 1,
    pinSalt: salt,
    pinHash: hash,
  };
  const server = await listen(createApp({ store, secureCookies: false }));
  try {
    const lookup = await call(server.base, 'GET', '/api/families/jingle-4821');
    assert.equal(lookup.status, 200);
    assert.equal(lookup.body.family.code, 'JINGLE-4821');
    assert.equal(lookup.body.family.name, 'Old Workshop');
    const login = await call(server.base, 'POST', '/api/families/JINGLE-4821/login', {
      body: { memberId: 'ada', pin: '1225' },
    });
    assert.equal(login.status, 200);
    assert.equal(login.body.me.name, 'Ada');
  } finally {
    await server.close();
  }
});

test('family creation is limited to 5 per ip per hour', async () => {
  const server = await appServer();
  try {
    const ip = '203.0.113.8, 10.1.1.1';
    for (let i = 0; i < 5; i++) {
      const created = await call(server.base, 'POST', '/api/families', {
        ip,
        body: { familyName: `Family ${i}`, name: 'Ada', pin: '1225' },
      });
      assert.equal(created.status, 201, `create ${i}`);
      assert.match(created.body.family.code, /^[A-Z]+-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
    }
    const blocked = await call(server.base, 'POST', '/api/families', {
      ip: '203.0.113.8',
      body: { familyName: 'One more', name: 'Ada', pin: '1225' },
    });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.family, undefined);

    const other = await call(server.base, 'POST', '/api/families', {
      ip: '203.0.113.9',
      body: { familyName: 'Next door', name: 'Bea', pin: '1225' },
    });
    assert.equal(other.status, 201);

    const fallback = await call(server.base, 'POST', '/api/families', {
      body: { familyName: 'No header', name: 'Cam', pin: '1225' },
    });
    assert.equal(fallback.status, 201);
  } finally {
    await server.close();
  }
});

test('code lookup returns 429 for known and unknown codes alike', async () => {
  const server = await appServer();
  try {
    const created = await call(server.base, 'POST', '/api/families', {
      body: { familyName: 'The Testers', name: 'Ada', pin: '1225' },
    });
    assert.equal(created.status, 201);
    const code = created.body.family.code;

    const hit = await call(server.base, 'GET', `/api/families/${code}`);
    assert.equal(hit.status, 200);
    assert.equal(hit.body.family.name, 'The Testers');
    const miss = await call(server.base, 'GET', '/api/families/JINGLE-0000');
    assert.equal(miss.status, 404);
    const missAgain = await call(server.base, 'GET', '/api/families/NOPE-ZZZZZZ');
    assert.deepEqual(missAgain.body, miss.body);

    for (let i = 0; i < 17; i++) {
      const attempt = await call(server.base, 'GET', `/api/families/MISS-${i}`);
      assert.equal(attempt.status, 404);
    }

    const limited = [];
    limited.push(await call(server.base, 'GET', `/api/families/${code}`));
    limited.push(await call(server.base, 'GET', '/api/families/JINGLE-0000'));
    limited.push(await call(server.base, 'POST', `/api/families/${code}/join`, {
      body: { name: 'Bea', pin: '4444' },
    }));
    limited.push(await call(server.base, 'POST', '/api/families/JINGLE-0000/join', {
      body: { name: 'Bea', pin: '4444' },
    }));
    for (const res of limited) assert.equal(res.status, 429);
    assert.deepEqual(limited[1].body, limited[0].body);
    assert.deepEqual(limited[2].body, limited[0].body);
    assert.deepEqual(limited[3].body, limited[0].body);
    assert.equal(limited[0].body.family, undefined);
  } finally {
    await server.close();
  }
});

test('a memory lockout does not survive a new limiter', async () => {
  const store = await createStore({ memory: true });
  const first = await listen(createApp({ store, limits: createLimits(), secureCookies: false }));
  let code;
  let memberId;
  try {
    const created = await call(first.base, 'POST', '/api/families', {
      body: { familyName: 'Locks', name: 'Ada', pin: '1225' },
    });
    code = created.body.family.code;
    memberId = created.body.me.id;
    for (let i = 0; i < 5; i++) {
      const wrong = await call(first.base, 'POST', `/api/families/${code}/login`, {
        body: { memberId, pin: '0000' },
      });
      assert.equal(wrong.status, 401);
    }
    const locked = await call(first.base, 'POST', `/api/families/${code}/login`, {
      body: { memberId, pin: '1225' },
    });
    assert.equal(locked.status, 429);
  } finally {
    await first.close();
  }

  const second = await listen(createApp({ store, limits: createLimits(), secureCookies: false }));
  try {
    const back = await call(second.base, 'POST', `/api/families/${code}/login`, {
      body: { memberId, pin: '1225' },
    });
    assert.equal(back.status, 200);
  } finally {
    await second.close();
  }
});

function fakeRedis() {
  const kv = new Map();
  const cmds = [];
  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'WRONGPASS' }));
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const args = JSON.parse(raw);
    const cmd = String(args[0]).toUpperCase();
    const key = args[1];
    cmds.push([cmd, key]);
    const now = Date.now();
    const read = () => {
      const entry = kv.get(key);
      if (!entry) return null;
      if (entry.expiresAt && entry.expiresAt <= now) {
        kv.delete(key);
        return null;
      }
      return entry;
    };
    let result;
    if (cmd === 'GET') {
      result = read()?.value ?? null;
    } else if (cmd === 'SET') {
      kv.set(key, { value: String(args[2]), expiresAt: 0 });
      result = 'OK';
    } else if (cmd === 'INCR') {
      const entry = read();
      const n = (entry ? Number(entry.value) : 0) + 1;
      kv.set(key, { value: String(n), expiresAt: entry?.expiresAt || 0 });
      result = n;
    } else if (cmd === 'EXPIRE') {
      const entry = read();
      if (!entry) result = 0;
      else {
        entry.expiresAt = now + Number(args[2]) * 1000;
        result = 1;
      }
    } else if (cmd === 'TTL') {
      const entry = read();
      if (!entry) result = -2;
      else if (!entry.expiresAt) result = -1;
      else result = Math.max(0, Math.ceil((entry.expiresAt - now) / 1000));
    } else if (cmd === 'DEL') {
      result = kv.delete(key) ? 1 : 0;
    } else {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `unknown ${cmd}` }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ result }));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        cmds,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function spawnServer(env) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (chunk) => {
    out += chunk;
  });
  child.stderr.on('data', (chunk) => {
    out += chunk;
  });
  return { child, output: () => out };
}

function started(child, output) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const succeed = () => {
      if (settled || !output().includes('Family Santa is open') || !output().includes('Storage:')) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`server did not listen:\n${output()}`));
    }, 8000);
    child.stdout.on('data', succeed);
    child.stderr.on('data', succeed);
    child.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`server exited ${code} before listening:\n${output()}`));
    });
    succeed();
  });
}

function stopped(child) {
  return new Promise((resolve) => {
    if (child.exitCode != null) return resolve();
    child.once('exit', () => resolve());
    child.kill('SIGTERM');
  });
}

test('upstash lockouts and rate limits survive a server restart', async () => {
  const redis = await fakeRedis();
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'family-santa-'));
  const otherDir = await fs.mkdtemp(path.join(os.tmpdir(), 'family-santa-'));
  const baseEnv = {
    HOST: '127.0.0.1',
    RENDER: '',
    CURSOR_APP_ID: '',
    UPSTASH_REDIS_REST_URL: redis.url,
    UPSTASH_REDIS_REST_TOKEN: TOKEN,
  };
  let code;
  let memberId;
  const firstPort = await new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close((err) => (err ? reject(err) : resolve(port)));
    });
  });

  const first = spawnServer({ ...baseEnv, PORT: String(firstPort), DATA_DIR: dataDir });
  try {
    await started(first.child, first.output);
    assert.match(first.output(), /Storage: upstash redis/);
    const base = `http://127.0.0.1:${firstPort}`;
    for (let i = 0; i < 5; i++) {
      const created = await call(base, 'POST', '/api/families', {
        body: { familyName: `Family ${i}`, name: 'Ada', pin: '1225' },
      });
      assert.equal(created.status, 201);
      code = created.body.family.code;
      memberId = created.body.me.id;
    }
    assert.equal((await call(base, 'POST', '/api/families', {
      body: { familyName: 'Too many', name: 'Ada', pin: '1225' },
    })).status, 429);
    for (let i = 0; i < 5; i++) {
      assert.equal((await call(base, 'POST', `/api/families/${code}/login`, {
        body: { memberId, pin: '0000' },
      })).status, 401);
    }
    assert.equal((await call(base, 'POST', `/api/families/${code}/login`, {
      body: { memberId, pin: '1225' },
    })).status, 429);
  } catch (err) {
    first.child.kill('SIGKILL');
    throw err;
  }
  await stopped(first.child);

  const secondPort = await new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
  const second = spawnServer({ ...baseEnv, PORT: String(secondPort), DATA_DIR: otherDir });
  try {
    await started(second.child, second.output);
    const base = `http://127.0.0.1:${secondPort}`;
    const stillLimited = await call(base, 'POST', '/api/families', {
      body: { familyName: 'After restart', name: 'Ada', pin: '1225' },
    });
    assert.equal(stillLimited.status, 429);
    const stillLocked = await call(base, 'POST', `/api/families/${code}/login`, {
      body: { memberId, pin: '1225' },
    });
    assert.equal(stillLocked.status, 429);
    const lookup = await call(base, 'GET', `/api/families/${code}`);
    assert.equal(lookup.status, 200);
    assert.equal(lookup.body.family.name, 'Family 4');
    const elsewhere = await call(base, 'POST', '/api/families', {
      ip: '198.51.100.20',
      body: { familyName: 'Other network', name: 'Bea', pin: '4444' },
    });
    assert.equal(elsewhere.status, 201);

    const incrKeys = redis.cmds.filter(([cmd]) => cmd === 'INCR').map(([, key]) => key);
    assert.ok(incrKeys.some((key) => key.startsWith('family-santa:rl:create:')));
    assert.ok(incrKeys.some((key) => key.startsWith('family-santa:rl:lookup:')));
    assert.ok(incrKeys.some((key) => key === `family-santa:lock:${memberId}`));
    assert.equal(incrKeys.includes('family-santa:db'), false);
    assert.ok(redis.cmds.some(([cmd, key]) => cmd === 'EXPIRE' && key.startsWith('family-santa:rl:')));
    assert.ok(redis.cmds.some(([cmd, key]) => cmd === 'EXPIRE' && key.startsWith('family-santa:lock:')));
    assert.deepEqual(await fs.readdir(otherDir), []);
  } finally {
    second.child.kill('SIGKILL');
    await redis.close();
    await fs.rm(dataDir, { recursive: true, force: true });
    await fs.rm(otherDir, { recursive: true, force: true });
  }
});
