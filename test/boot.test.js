import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((err) => (err ? reject(err) : resolve(port)));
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
  child.stdout.on('data', (d) => {
    out += d;
  });
  child.stderr.on('data', (d) => {
    out += d;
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
    }, 5000);
    child.stdout.on('data', succeed);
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

function untilExit(env, timeoutMs = 4000) {
  const { child, output } = spawnServer(env);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ code: null, out: output(), timedOut: true });
    }, timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, out: output(), timedOut: false });
    });
  });
}

function client(base) {
  let cookie = '';
  return async function call(method, path, body) {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(cookie && { cookie }),
        ...(method !== 'GET' && { 'content-type': 'application/json' }),
      },
      body: method !== 'GET' ? JSON.stringify(body || {}) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
}

test('file fallback serves the workshop and keeps it across a restart', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'family-santa-'));
  const port = await freePort();
  const env = {
    PORT: String(port),
    HOST: '0.0.0.0',
    DATA_DIR: dataDir,
    UPSTASH_REDIS_REST_URL: '',
    UPSTASH_REDIS_REST_TOKEN: '',
    RENDER: '',
    CURSOR_APP_ID: '',
    NODE_ENV: '',
  };
  const base = `http://127.0.0.1:${port}`;

  const first = spawnServer(env);
  try {
    await started(first.child, first.output);
    assert.match(first.output(), /Storage: file/);

    const mom = client(base);
    const ray = client(base);
    const created = await mom('POST', '/api/families', {
      familyName: 'Boot Testers',
      name: 'Mom',
      pin: '1225',
      color: 'pine',
    });
    assert.equal(created.status, 201);
    const code = created.body.family.code;
    const momId = created.body.me.id;

    const wish = await mom('POST', `/api/members/${momId}/items`, {
      title: 'Wool scarf',
      price: '40',
      want: 3,
    });
    assert.equal(wish.status, 201);

    const joined = await ray('POST', `/api/families/${code}/join`, { name: 'Ray', pin: '4444' });
    assert.equal(joined.status, 201);
    const dibs = await ray('POST', `/api/items/${wish.body.id}/dibs`);
    assert.equal(dibs.status, 201);

    const ownList = await mom('GET', `/api/members/${momId}`);
    assert.equal(ownList.body.shielded, true);
    assert.equal('claim' in ownList.body.items[0], false);

    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Family Santa/);

    await stopped(first.child);
  } catch (err) {
    first.child.kill('SIGKILL');
    throw err;
  }

  const saved = JSON.parse(await fs.readFile(path.join(dataDir, 'family-santa.json'), 'utf8'));
  const memberNames = Object.values(saved.members).map((m) => m.name).sort();
  assert.deepEqual(memberNames, ['Mom', 'Ray']);

  const second = spawnServer(env);
  try {
    await started(second.child, second.output);
    const mom = client(base);
    const back = await mom('POST', `/api/families/${Object.values(saved.families)[0].code}/login`, {
      memberId: Object.values(saved.members).find((m) => m.name === 'Mom').id,
      pin: '1225',
    });
    assert.equal(back.status, 200);
    const list = await mom('GET', `/api/members/${back.body.me.id}`);
    assert.equal(list.body.items[0].title, 'Wool scarf');
    assert.equal('claim' in list.body.items[0], false);
  } finally {
    second.child.kill('SIGKILL');
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('a published app without Upstash stays up in memory', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'family-santa-'));
  const port = await freePort();
  const running = spawnServer({
    PORT: String(port),
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    RENDER: '',
    UPSTASH_REDIS_REST_URL: '',
    UPSTASH_REDIS_REST_TOKEN: '',
    CURSOR_APP_ID: 'app_test',
  });
  try {
    await started(running.child, running.output);
    assert.match(running.output(), /Storage: memory/);
    assert.match(running.output(), /UPSTASH_REDIS_REST_URL/);
    assert.match(running.output(), /UPSTASH_REDIS_REST_TOKEN/);
    const res = await fetch(`http://127.0.0.1:${port}/api/session`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { me: null });
    const health = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { storage: 'memory', sharedHost: false, backup: false, detail: 'missing' });
    const blocked = await fetch(`http://127.0.0.1:${port}/api/families`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ familyName: 'Nope', name: 'Mom', pin: '1225' }),
    });
    assert.equal(blocked.status, 503);
    assert.deepEqual(await fs.readdir(dataDir), []);
  } finally {
    running.child.kill('SIGKILL');
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('Render without Upstash exits before listening', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'family-santa-'));
  try {
    const result = await untilExit({
      PORT: '3999',
      DATA_DIR: dataDir,
      RENDER: 'true',
      UPSTASH_REDIS_REST_URL: '',
      UPSTASH_REDIS_REST_TOKEN: '',
    });
    assert.equal(result.timedOut, false);
    assert.equal(result.code, 1);
    assert.match(result.out, /UPSTASH_REDIS_REST_URL/);
    assert.match(result.out, /UPSTASH_REDIS_REST_TOKEN/);
    assert.doesNotMatch(result.out, /Family Santa is open/);
    assert.deepEqual(await fs.readdir(dataDir), []);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('the home page loads when the public folder is not on disk', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'family-santa-pack-'));
  // The host runs server.js by itself: no lib directory and no public folder.
  await fs.cp(path.join(root, 'server.js'), path.join(dir, 'server.js'));
  await fs.cp(path.join(root, 'package.json'), path.join(dir, 'package.json'));
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: dir,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR: path.join(dir, 'data'),
      UPSTASH_REDIS_REST_URL: '',
      UPSTASH_REDIS_REST_TOKEN: '',
      RENDER: '',
      CURSOR_APP_ID: '',
      NODE_ENV: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => {
    out += d;
  });
  child.stderr.on('data', (d) => {
    out += d;
  });
  try {
    await started(child, () => out);
    const home = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(home.status, 200);
    assert.match(await home.text(), /Family Santa/);
    assert.equal((await fetch(`http://127.0.0.1:${port}/css/styles.css`)).status, 200);
    assert.equal((await fs.readdir(dir)).includes('lib'), false);
    assert.equal((await fs.readdir(dir)).includes('public'), false);
    const session = await fetch(`http://127.0.0.1:${port}/api/session`);
    assert.equal(session.status, 200);
    assert.deepEqual(await session.json(), { me: null });
  } finally {
    child.kill('SIGKILL');
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a published app still opens when Upstash rejects the token', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'family-santa-'));
  const fake = http.createServer((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'WRONGPASS invalid token' }));
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const port = await freePort();
  const running = spawnServer({
    PORT: String(port),
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    RENDER: '',
    CURSOR_APP_ID: 'app_test',
    UPSTASH_REDIS_REST_URL: `http://127.0.0.1:${fake.address().port}`,
    UPSTASH_REDIS_REST_TOKEN: 'not-a-real-token',
  });
  try {
    await started(running.child, running.output);
    assert.match(running.output(), /Storage: memory/);
    assert.match(running.output(), /Writes return 503/);
    const home = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(home.status, 200);
    assert.match(await home.text(), /Family Santa/);
    const session = await fetch(`http://127.0.0.1:${port}/api/session`);
    assert.equal(session.status, 200);
    assert.deepEqual(await session.json(), { me: null });
    const health = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.deepEqual(await health.json(), {
      storage: 'memory',
      sharedHost: false,
      backup: false,
      detail: 'rejected',
      upstashStatus: 401,
    });
    const blocked = await fetch(`http://127.0.0.1:${port}/api/families`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ familyName: 'Nope', name: 'Mom', pin: '1225' }),
    });
    assert.equal(blocked.status, 503);
  } finally {
    running.child.kill('SIGKILL');
    fake.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('rejected Upstash credentials do not write a file and the site still opens', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'family-santa-'));
  const fake = http.createServer((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'WRONGPASS invalid token' }));
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const port = await freePort();
  const running = spawnServer({
    PORT: String(port),
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    RENDER: '',
    CURSOR_APP_ID: '',
    NODE_ENV: '',
    UPSTASH_REDIS_REST_URL: `http://127.0.0.1:${fake.address().port}`,
    UPSTASH_REDIS_REST_TOKEN: 'not-a-real-token',
  });
  try {
    await started(running.child, running.output);
    assert.match(running.output(), /Upstash rejected \(401\)/);
    assert.match(running.output(), /Storage: memory/);
    assert.match(running.output(), /Writes return 503/);
    const home = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(home.status, 200);
    assert.match(await home.text(), /Family Santa/);
    const blocked = await fetch(`http://127.0.0.1:${port}/api/families`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ familyName: 'Nope', name: 'Mom', pin: '1225' }),
    });
    assert.equal(blocked.status, 503);
    assert.deepEqual(await fs.readdir(dataDir), []);
  } finally {
    running.child.kill('SIGKILL');
    fake.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('a published server loads FIRESIDE from Upstash and leaves the live key untouched', async () => {
  const original = JSON.stringify({
    version: 1,
    families: {
      fam1: { id: 'fam1', name: 'Fireside', code: 'FIRESIDE-5481', organizerIds: ['m1'] },
      test1: { id: 'test1', name: 'Toffee', code: 'TOFFEE-6NTJ7A', organizerIds: [] },
    },
    members: { m1: { id: 'm1', familyId: 'fam1', name: 'Ada', color: 'pine', managed: false, pinHash: 'x' } },
    items: {},
    claims: {},
    sessions: {},
    activity: [],
  });
  const kv = new Map([['family-santa:db', original]]);
  const fake = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const args = JSON.parse(body);
    const [cmd, key, value] = args;
    let result = null;
    if (cmd === 'GET') result = kv.get(key) ?? null;
    else if (cmd === 'SET') {
      kv.set(key, value);
      result = 'OK';
    } else if (cmd === 'INCR') {
      const n = Number(kv.get(key) || 0) + 1;
      kv.set(key, String(n));
      result = n;
    } else if (cmd === 'EXPIRE' || cmd === 'DEL') result = 1;
    else if (cmd === 'TTL') result = 60;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ result }));
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'family-santa-'));
  const port = await freePort();
  const running = spawnServer({
    PORT: String(port),
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    RENDER: '',
    CURSOR_APP_ID: 'app_test',
    UPSTASH_REDIS_REST_URL: `http://127.0.0.1:${fake.address().port}`,
    UPSTASH_REDIS_REST_TOKEN: 'test-token',
  });
  try {
    await started(running.child, running.output);
    assert.match(running.output(), /Storage: upstash redis/);
    assert.match(running.output(), /does not match the shared database/);
    assert.doesNotMatch(running.output(), /test-token/);
    const health = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { storage: 'upstash', sharedHost: false, backup: true, detail: 'ok' });
    const found = await fetch(`http://127.0.0.1:${port}/api/families/FIRESIDE-5481`);
    assert.equal(found.status, 200);
    const body = await found.json();
    assert.equal(body.family.code, 'FIRESIDE-5481');
    assert.equal(body.family.name, 'Fireside');
    assert.equal(kv.get('family-santa:db'), original);
    assert.equal(kv.get('family-santa:db:backup-20261216'), original);
    assert.equal((await fs.readdir(dataDir)).includes('family-santa.json'), false);
  } finally {
    running.child.kill('SIGKILL');
    fake.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
