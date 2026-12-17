import http from 'node:http';
import { createStore, upstashHostMatches } from './store.js';
import { createApp } from './app.js';
import { createLimits } from './limits.js';

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const upstashUrl = (process.env.UPSTASH_REDIS_REST_URL || '').trim();
const upstashToken = (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
// Set on the published host, and nowhere else. Its disk, /tmp included, is
// wiped when the server restarts. NODE_ENV=production is also set there.
const published = (process.env.CURSOR_APP_ID || '').trim() !== '' || process.env.NODE_ENV === 'production';

// Render sets RENDER=true. Its free web services wipe the local disk on
// restart and after idle spin-down, so a missing Upstash config must not
// quietly fall back to a file.
if (process.env.RENDER === 'true' && (!upstashUrl || !upstashToken)) {
  console.error(
    '[family-santa] Running on Render without Upstash. The free disk is wiped when the service restarts or spins down, so the wish list would disappear. Set both UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.',
  );
  process.exit(1);
}

if (upstashUrl) {
  console.log(
    upstashHostMatches(upstashUrl)
      ? '[family-santa] Upstash REST host matches the shared database.'
      : '[family-santa] Upstash REST host does not match the shared database.',
  );
}

function upstashFailure(err) {
  const status = Number(String(err?.message || '').match(/Upstash (\d+):/)?.[1] || 0);
  return status ? { detail: 'rejected', upstashStatus: status } : { detail: 'unreachable' };
}

let store;
const secretsMissing = !upstashUrl || !upstashToken;
if (published && secretsMissing) {
  // The home page still has to load for the host check. Writes must not
  // pretend that an empty memory database is the shared workshop.
  console.error(
    '[family-santa] Production is missing UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN. Refusing to keep wishes in memory. Writes return 503.',
  );
  store = await createStore({ memory: true, readOnly: true });
  store.detail = 'missing';
} else {
  try {
    store = await createStore({
      dataDir: process.env.DATA_DIR || './data',
      upstashUrl,
      upstashToken,
    });
    store.detail = 'ok';
  } catch (err) {
    const failure = upstashFailure(err);
    console.error(
      failure.upstashStatus
        ? `[family-santa] Upstash rejected (${failure.upstashStatus}). Refusing to keep wishes in memory. Writes return 503.`
        : '[family-santa] Upstash is unreachable. Refusing to keep wishes in memory. Writes return 503.',
    );
    store = await createStore({ memory: true, readOnly: true });
    store.detail = failure.detail;
    if (failure.upstashStatus) store.upstashStatus = failure.upstashStatus;
  }
}
store.sharedHost = upstashHostMatches(upstashUrl);

// Rate limits share Redis only after the workshop itself loaded. A failed
// Upstash call must not turn every family lookup into a 500.

const limits = createLimits(store.storage === 'upstash' ? { upstashUrl, upstashToken } : {});
const server = http.createServer(createApp({ store, limits }));
server.on('error', (err) => {
  console.error(`[family-santa] ${err.message}`);
});
server.listen(PORT, HOST, () => {
  console.log(`Family Santa is open for business at http://localhost:${PORT}`);
  console.log(`Storage: ${store.kind}`);
});

async function shutdown() {
  server.close();
  await store.flush();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
