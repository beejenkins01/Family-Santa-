import http from 'node:http';
import { createStore } from './lib/store.js';
import { createApp } from './lib/app.js';
import { createLimits } from './lib/limits.js';

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const upstashUrl = (process.env.UPSTASH_REDIS_REST_URL || '').trim();
const upstashToken = (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
// Set on the published host, and nowhere else. Its disk, /tmp included, is
// wiped when the server restarts.
const published = (process.env.CURSOR_APP_ID || '').trim() !== '';

// Render sets RENDER=true. Its free web services wipe the local disk on
// restart and after idle spin-down, so a missing Upstash config must not
// quietly fall back to a file.
if (process.env.RENDER === 'true' && (!upstashUrl || !upstashToken)) {
  console.error(
    '[family-santa] Running on Render without Upstash. The free disk is wiped when the service restarts or spins down, so the wish list would disappear. Set both UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.',
  );
  process.exit(1);
}

// The published host should still boot before those secrets exist (the health
// check is GET /api/session). Memory is the sample database until they do.
const memoryUntilUpstash = published && !upstashUrl && !upstashToken;
if (memoryUntilUpstash) {
  console.warn(
    '[family-santa] Published without Upstash. This host drops local files on restart, so wishes stay in memory until then. Set both UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN to keep the list.',
  );
}

let store;
try {
  store = await createStore({
    dataDir: process.env.DATA_DIR || './data',
    upstashUrl,
    upstashToken,
    memory: memoryUntilUpstash,
  });
} catch (err) {
  console.error(`[family-santa] ${err.message}`);
  // The publish check opens the site with no extra files and may not reach
  // Upstash. Exiting here turns the home page into a host 500. Keep serving.
  if (!published) process.exit(1);
  console.error('[family-santa] Opening with memory so the site can load. Wishes are not saved until Upstash answers.');
  store = await createStore({ memory: true });
}

const limits = createLimits({ upstashUrl, upstashToken });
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
