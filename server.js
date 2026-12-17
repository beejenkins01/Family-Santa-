// Self-contained server. The host runs this file by itself.

// lib/entry.js
import http from "node:http";

// lib/store.js
import fs from "node:fs/promises";
import path from "node:path";
var emptyDb = () => ({
  version: 1,
  families: {},
  members: {},
  items: {},
  claims: {},
  sessions: {},
  activity: []
});
function fileAdapter(dataDir) {
  const file = path.resolve(dataDir, "family-santa.json");
  return {
    kind: `file (${file})`,
    async load() {
      try {
        return JSON.parse(await fs.readFile(file, "utf8"));
      } catch (err) {
        if (err.code === "ENOENT") return null;
        throw err;
      }
    },
    async save(json) {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, json);
      await fs.rename(tmp, file);
    }
  };
}
var DB_KEY = "family-santa:db";
var BACKUP_KEY = "family-santa:db:backup-20261216";
var TEST_FAMILY_CODES = /* @__PURE__ */ new Set(["PINECONE-GGLX4X", "TOFFEE-6NTJ7A", "FROSTY-ZTWFLU"]);
function rawText(raw) {
  if (raw == null) return null;
  return typeof raw === "string" ? raw : JSON.stringify(raw);
}
function dropTestFamilies(data) {
  const dropIds = /* @__PURE__ */ new Set();
  for (const [id, family] of Object.entries(data.families || {})) {
    if (family && TEST_FAMILY_CODES.has(family.code)) dropIds.add(id);
  }
  if (dropIds.size === 0) return;
  for (const id of dropIds) delete data.families[id];
  for (const bucket of ["members", "items", "claims"]) {
    for (const [id, row] of Object.entries(data[bucket] || {})) {
      if (dropIds.has(row?.familyId)) delete data[bucket][id];
    }
  }
  if (Array.isArray(data.activity)) {
    data.activity = data.activity.filter((row) => !dropIds.has(row?.familyId));
  }
}
function upstashAdapter(url, token, key = DB_KEY) {
  let protectedFamilyIds = /* @__PURE__ */ new Set();
  let backup = false;
  async function command(args) {
    let res;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(args),
        signal: AbortSignal.timeout(8e3)
      });
    } catch (err) {
      const why = err?.cause?.code || err?.message || "network error";
      throw new Error(
        `Upstash request failed (${why}). Check UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.`
      );
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.error) {
      throw new Error(
        `Upstash ${res.status}: ${body.error || "request failed"}. Check UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.`
      );
    }
    return body.result;
  }
  return {
    kind: "upstash redis",
    get backup() {
      return backup;
    },
    protect(ids) {
      protectedFamilyIds = new Set(ids);
    },
    async load() {
      const raw = await command(["GET", key]);
      const existingBackup = await command(["GET", BACKUP_KEY]);
      const text2 = rawText(raw);
      if (existingBackup == null && text2 != null) {
        await command(["SET", BACKUP_KEY, text2]);
        backup = true;
      } else if (existingBackup != null) {
        backup = true;
      }
      return text2 ? JSON.parse(text2) : null;
    },
    async save(json) {
      let next;
      try {
        next = JSON.parse(json);
      } catch {
        const err = new Error("Refusing to write a workshop document that is not JSON.");
        err.refused = true;
        throw err;
      }
      for (const id of protectedFamilyIds) {
        if (!next.families?.[id]) {
          const err = new Error("Refusing to replace the shared workshop with a copy that drops a saved family.");
          err.refused = true;
          throw err;
        }
      }
      await command(["SET", key, json]);
    }
  };
}
function memoryAdapter() {
  let saved = null;
  return {
    kind: "memory",
    async load() {
      return saved ? JSON.parse(saved) : null;
    },
    async save(json) {
      saved = json;
    }
  };
}
function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}
var SHARED_UPSTASH_HOST = "singular-loon-181370.upstash.io";
function upstashHostMatches(url) {
  try {
    return new URL(url).host === SHARED_UPSTASH_HOST;
  } catch {
    return false;
  }
}
async function createStore({
  dataDir = "./data",
  upstashUrl: upstashUrl2,
  upstashToken: upstashToken2,
  memory = false,
  readOnly = false,
  debounceMs = 150
} = {}) {
  const url = trimmed(upstashUrl2);
  const token = trimmed(upstashToken2);
  if (!memory && (url && !token || !url && token)) {
    throw new Error(
      "Set both UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN, or leave both unset to keep the local JSON file. Refusing to start with only one of them set."
    );
  }
  const writable = !readOnly;
  const adapter = !writable || memory ? memoryAdapter() : url ? upstashAdapter(url.replace(/\/+$/, ""), token) : fileAdapter(dataDir);
  const data = { ...emptyDb(), ...await adapter.load() || {} };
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
    writing = writing.then(() => adapter.save(snapshot)).catch((err) => {
      if (err.refused) {
        dirty = false;
        refused = err;
        return;
      }
      console.error("[store] save failed, will retry on next change:", err.message);
      dirty = true;
    });
    return writing.then(() => {
      if (refused) throw refused;
    });
  }
  const storage = adapter.kind === "upstash redis" ? "upstash" : adapter.kind === "memory" ? "memory" : "file";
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
    flush
  };
}

// lib/app.js
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path2 from "node:path";
import { fileURLToPath } from "node:url";

// lib/auth.js
import { randomBytes, scryptSync, timingSafeEqual, createHash, randomInt } from "node:crypto";
var newId = () => randomBytes(9).toString("base64url");
var newToken = () => randomBytes(32).toString("base64url");
var hashToken = (token) => createHash("sha256").update(token).digest("base64url");
function hashPin(pin) {
  const salt = randomBytes(16).toString("base64url");
  const hash = scryptSync(pin, salt, 32).toString("base64url");
  return { salt, hash };
}
function verifyPin(pin, salt, hash) {
  if (!salt || !hash) return false;
  const a = scryptSync(pin, salt, 32);
  const b = Buffer.from(hash, "base64url");
  return a.length === b.length && timingSafeEqual(a, b);
}
var CODE_WORDS = [
  "JINGLE",
  "TINSEL",
  "COCOA",
  "SLEIGH",
  "COOKIE",
  "MITTEN",
  "GARLAND",
  "SPRUCE",
  "HOLLY",
  "FROSTY",
  "PUDDING",
  "NUTMEG",
  "GINGER",
  "WREATH",
  "EGGNOG",
  "CAROL",
  "PINECONE",
  "SNOWDRIFT",
  "TOFFEE",
  "CINNAMON",
  "SPARKLE",
  "BAUBLE",
  "CHIMNEY",
  "FIRESIDE"
];
var CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function newFamilyCode(taken) {
  for (; ; ) {
    const word = CODE_WORDS[randomInt(CODE_WORDS.length)];
    let tail = "";
    for (let i = 0; i < 6; i++) tail += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    const code = `${word}-${tail}`;
    if (!taken(code)) return code;
  }
}

// lib/limits.js
var CREATE_LIMIT = 5;
var CREATE_WINDOW_SEC = 60 * 60;
var LOOKUP_LIMIT = 20;
var LOOKUP_WINDOW_SEC = 15 * 60;
var LOCK_FAILS = 5;
var LOCK_SEC = 5 * 60;
var FAIL_WINDOW_SEC = 24 * 60 * 60;
function clientIp(req) {
  const raw = req?.headers?.["x-forwarded-for"];
  const header = Array.isArray(raw) ? raw.join(",") : raw;
  if (typeof header === "string") {
    const first = header.split(",")[0].trim();
    if (first) return first;
  }
  const fallback = req?.socket?.remoteAddress;
  return fallback || "local";
}
function safeId(id) {
  const s = String(id || "").replace(/[^a-zA-Z0-9:._-]/g, "").slice(0, 80);
  return s || "unknown";
}
function memoryBackend() {
  const keys = /* @__PURE__ */ new Map();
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
    kind: "memory",
    async incr(key, windowSec) {
      let entry = live(key);
      if (!entry) {
        entry = { value: 0, expiresAt: windowSec > 0 ? Date.now() + windowSec * 1e3 : 0 };
        keys.set(key, entry);
      }
      entry.value += 1;
      return entry.value;
    },
    async expire(key, sec) {
      const entry = live(key);
      if (!entry) return 0;
      entry.expiresAt = Date.now() + sec * 1e3;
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
      return Math.max(0, Math.ceil((entry.expiresAt - Date.now()) / 1e3));
    },
    async del(key) {
      return keys.delete(key) ? 1 : 0;
    }
  };
}
function upstashBackend(url, token) {
  async function command(args) {
    let res;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(args)
      });
    } catch (err) {
      const why = err?.cause?.code || err?.message || "network error";
      throw new Error(`Upstash request failed (${why}). Check UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.`);
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.error) {
      throw new Error(
        `Upstash ${res.status}: ${body.error || "request failed"}. Check UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.`
      );
    }
    return body.result;
  }
  return {
    kind: "upstash redis",
    async incr(key, windowSec) {
      const n = Number(await command(["INCR", key]));
      if (n === 1 && windowSec > 0) await command(["EXPIRE", key, windowSec]);
      return n;
    },
    async expire(key, sec) {
      return command(["EXPIRE", key, sec]);
    },
    async get(key) {
      const value = await command(["GET", key]);
      return value == null ? null : String(value);
    },
    async ttl(key) {
      return Number(await command(["TTL", key]));
    },
    async del(key) {
      return command(["DEL", key]);
    }
  };
}
function createLimits({ upstashUrl: upstashUrl2 = "", upstashToken: upstashToken2 = "" } = {}) {
  const url = String(upstashUrl2 || "").trim().replace(/\/+$/, "");
  const token = String(upstashToken2 || "").trim();
  const backend = url && token ? upstashBackend(url, token) : memoryBackend();
  async function allow(bucket, id, limit, windowSec) {
    const n = await backend.incr(`family-santa:rl:${bucket}:${safeId(id)}`, windowSec);
    return n <= limit;
  }
  return {
    kind: backend.kind,
    allowCreate(ip) {
      return allow("create", ip, CREATE_LIMIT, CREATE_WINDOW_SEC);
    },
    allowLookup(ip) {
      return allow("lookup", ip, LOOKUP_LIMIT, LOOKUP_WINDOW_SEC);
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
    }
  };
}

// lib/static-files.js
var STATIC_FILES = {
  "/css/styles.css": [
    "/* ============================================================\n   Family Santa\n   A printed-paper Christmas: cream stock, ink outlines, hard\n   offset shadows, gift tags, rubber stamps, string lights",
    ".\n   ============================================================ */\n\n:root {\n  --paper: #f6eedd;\n  --paper-2: #ecdfc3;\n  --card: #fffaf0;\n  --cream: #fff5e3;\n  --ink: #2b1d16;\n  --ink-soft: #6e5848;\n",
    "  --red: #c63a2e;\n  --red-deep: #9e2b21;\n  --pine: #1e5640;\n  --pine-deep: #123828;\n  --night: #0f2e22;\n  --gold: #e0a12f;\n  --gold-soft: #f7dc9c;\n  --frost: #3f7d9c;\n\n  --display: 'Shrikhand', 'Coope",
    "r Black', Georgia, serif;\n  --body: 'Atkinson Hyperlegible', 'Trebuchet MS', system-ui, sans-serif;\n  --hand: 'Gochi Hand', 'Comic Sans MS', cursive;\n  --mono: 'Courier Prime', 'Courier New', monospac",
    `e;

  --radius: 12px;
  --shadow: 4px 4px 0 var(--ink);
  --shadow-lg: 6px 6px 0 var(--ink);
  --line: 2.5px solid var(--ink);
  --page-w: 1120px;

  --grain: url("data:image/svg+xml;utf8,<svg xmlns='`,
    "http://www.w3.org/2000/svg' width='180' height='180'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='2' stitchTiles='stitch'/><feColorMatrix values='0 0 0 0 .32  0 0 0",
    ` 0 .22  0 0 0 0 .13  0 0 0 .55 0'/></filter><rect width='100%' height='100%' filter='url(%23n)' opacity='.32'/></svg>");
  --wire: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' `,
    `width='44' height='34'><path d='M-1 5 Q22 22 45 5' fill='none' stroke='%232b1d16' stroke-width='2'/></svg>");
}

*,
*::before,
*::after { box-sizing: border-box; }

html { -webkit-text-size-adjust: 10`,
    "0%; }\n\nbody {\n  margin: 0;\n  min-height: 100vh;\n  font: 400 17px/1.5 var(--body);\n  color: var(--ink);\n  background-color: var(--paper);\n  background-image: var(--grain);\n  -webkit-font-smoothing: ant",
    "ialiased;\n}\n\nimg, svg { display: block; max-width: 100%; }\na { color: inherit; }\nbutton, input, textarea, select { font: inherit; color: inherit; }\nbutton { cursor: pointer; }\n::selection { background",
    ": var(--gold-soft); }\n\n:focus-visible { outline: 3px solid var(--gold); outline-offset: 3px; border-radius: 6px; }\n\n.sr { position: absolute !important; width: 1px; height: 1px; overflow: hidden; clip",
    ": rect(0 0 0 0); white-space: nowrap; }\n\n.ico { width: 1.15em; height: 1.15em; flex: none; }\n\n/* ---------- type ---------- */\n\n.hand { font-family: var(--hand); }\n\n.kicker {\n  margin: 0 0 4px;\n  font",
    ": 700 12.5px/1.2 var(--mono);\n  letter-spacing: .16em;\n  text-transform: uppercase;\n  color: var(--ink-soft);\n}\n\n.page-title,\n.title {\n  margin: 0;\n  font: 400 clamp(2rem, 5.4vw, 3.3rem)/1.02 var(--di",
    "splay);\n  color: var(--red);\n  text-shadow: 3px 3px 0 var(--ink);\n  letter-spacing: .005em;\n}\n.title { font-size: clamp(1.9rem, 6vw, 2.6rem); }\n\n.section-title {\n  margin: 0 0 4px;\n  font: 400 clamp(1",
    ".5rem, 3.6vw, 2rem)/1.1 var(--display);\n  color: var(--pine);\n}\n\n.sub { margin: 6px 0 0; color: var(--ink-soft); max-width: 60ch; }\n\n.empty-note {\n  margin: 8px 0;\n  font: 22px/1.3 var(--hand);\n  colo",
    "r: var(--ink-soft);\n}\n\nq { quotes: '\u201C' '\u201D'; font-style: italic; }\n\n/* ---------- buttons ---------- */\n\n.btn {\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n  gap: .45em;\n ",
    " padding: .72em 1.15em;\n  border: var(--line);\n  border-radius: var(--radius);\n  background: var(--card);\n  color: var(--ink);\n  font-weight: 700;\n  font-size: 1rem;\n  line-height: 1.1;\n  text-decorat",
    "ion: none;\n  box-shadow: 3px 3px 0 var(--ink);\n  transition: transform .08s ease, box-shadow .08s ease, background-color .15s;\n  white-space: nowrap;\n  -webkit-tap-highlight-color: transparent;\n}\n.btn",
    ":hover { transform: translate(-1px, -1px); box-shadow: 4px 4px 0 var(--ink); }\n.btn:active { transform: translate(3px, 3px); box-shadow: 0 0 0 var(--ink); }\n.btn[disabled] { opacity: .6; pointer-event",
    "s: none; }\n.btn-red { background: var(--red); color: var(--cream); }\n.btn-red:hover { background: #d5463a; }\n.btn-pine { background: var(--pine); color: var(--cream); }\n.btn-pine:hover { background: #",
    "256a4f; }\n.btn-gold { background: var(--gold); }\n.btn-ghost { background: transparent; box-shadow: none; border-color: transparent; text-decoration: underline; text-underline-offset: 3px; padding-inli",
    "ne: .5em; }\n.btn-ghost:hover { box-shadow: none; transform: none; color: var(--red); }\n.btn-sm { padding: .5em .8em; font-size: .9rem; box-shadow: 2px 2px 0 var(--ink); }\n.btn-lg { padding: .9em 1.4em",
    "; font-size: 1.1rem; box-shadow: var(--shadow); }\n.btn-row { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 14px; }\n\n.icon-btn {\n  display: inline-grid;\n  place-items: center;\n  width: 38px;\n ",
    " height: 38px;\n  border: 2px solid transparent;\n  border-radius: 10px;\n  background: transparent;\n  color: var(--ink-soft);\n}\n.icon-btn:hover { border-color: var(--ink); color: var(--red); background:",
    " var(--card); }\n\n.chip {\n  display: inline-flex;\n  align-items: center;\n  padding: 2px 9px;\n  border: 2px solid var(--ink);\n  border-radius: 999px;\n  font: 700 13px/1.4 var(--mono);\n  background: var(",
    "--gold-soft);\n  white-space: nowrap;\n}\n\n/* ---------- forms ---------- */\n\n.field { display: grid; gap: 6px; margin: 0 0 14px; border: 0; padding: 0; min-width: 0; }\n.field > span,\n.field > legend { f",
    "ont-weight: 700; font-size: .95rem; padding: 0; }\n.field small { font-weight: 400; color: var(--ink-soft); }\n.field-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); ga",
    "p: 0 14px; }\n\ninput:not([type=radio]):not([type=checkbox]),\ntextarea {\n  width: 100%;\n  padding: .7em .85em;\n  border: var(--line);\n  border-radius: 10px;\n  background: #fffdf7;\n  box-shadow: inset 2p",
    "x 2px 0 rgba(43, 29, 22, .08);\n  font-size: 1rem;\n}\ninput::placeholder, textarea::placeholder { color: #a8968a; }\ntextarea { resize: vertical; min-height: 64px; }\n\n.pin-input {\n  font: 700 2rem/1 var(",
    "--mono) !important;\n  letter-spacing: .5em;\n  text-align: center;\n  padding: .45em .4em .4em .9em !important;\n  max-width: 260px;\n}\n\n.form-actions { display: flex; flex-wrap: wrap; gap: 10px; align-it",
    "ems: center; margin-top: 4px; }\n\n.pills, .want-pick { display: flex; flex-wrap: wrap; gap: 8px; }\n.want-pick legend { width: 100%; margin-bottom: 6px; }\n.pill { position: relative; }\n.pill input { pos",
    "ition: absolute; opacity: 0; inset: 0; }\n.pill span {\n  display: inline-block;\n  padding: .4em .85em;\n  border: 2px solid var(--ink);\n  border-radius: 999px;\n  background: var(--card);\n  font-weight: ",
    "700;\n  font-size: .9rem;\n  cursor: pointer;\n}\n.pill input:checked + span { background: var(--pine); color: var(--cream); box-shadow: 2px 2px 0 var(--ink); }\n.pill input:focus-visible + span { outline:",
    " 3px solid var(--gold); outline-offset: 2px; }\n\n.swatches { display: flex; flex-wrap: wrap; gap: 10px; }\n.swatch { position: relative; cursor: pointer; }\n.swatch input { position: absolute; opacity: 0",
    "; inset: 0; cursor: pointer; }\n.swatch-ball {\n  display: block;\n  width: 36px;\n  height: 36px;\n  border-radius: 50%;\n  border: 2.5px solid var(--ink);\n  background: radial-gradient(circle at 32% 28%, ",
    "rgba(255, 255, 255, .55) 0 12%, transparent 13%), var(--c);\n  transition: transform .15s;\n}\n.swatch input:checked + .swatch-ball { transform: scale(1.12); box-shadow: 0 0 0 3px var(--paper), 0 0 0 6px",
    " var(--ink); }\n.swatch input:focus-visible + .swatch-ball { outline: 3px solid var(--gold); outline-offset: 5px; }\n\n.toggle { display: inline-flex; align-items: center; gap: 8px; font-weight: 700; cur",
    "sor: pointer; user-select: none; }\n.toggle input { width: 20px; height: 20px; accent-color: var(--pine); }\n\ndetails > summary { cursor: pointer; font-weight: 700; list-style: none; }\ndetails > summary",
    "::-webkit-details-marker { display: none; }\ndetails > summary::before { content: '+'; display: inline-block; width: 1.1em; font-family: var(--mono); }\ndetails[open] > summary::before { content: '\u2013'; }",
    "\n\n/* ---------- string lights ---------- */\n\n.lights {\n  display: flex;\n  height: 34px;\n  overflow: hidden;\n  pointer-events: none;\n}\n.bulb-cell { flex: 0 0 44px; height: 34px; position: relative; bac",
    "kground: var(--wire) no-repeat; }\n.bulb {\n  position: absolute;\n  left: 50%;\n  top: 12px;\n  width: 11px;\n  height: 17px;\n  margin-left: -5.5px;\n  border: 1.5px solid rgba(43, 29, 22, .7);\n  border-rad",
    "ius: 50% 50% 50% 50% / 38% 38% 62% 62%;\n  background: radial-gradient(circle at 35% 30%, rgba(255, 255, 255, .7) 0 15%, transparent 30%), var(--b);\n  box-shadow: 0 0 12px 3px color-mix(in srgb, var(--",
    "b) 55%, transparent);\n  animation: twinkle 2.6s var(--d) ease-in-out infinite;\n}\n.bulb::before {\n  content: '';\n  position: absolute;\n  left: 50%;\n  top: -5px;\n  width: 7px;\n  height: 5px;\n  margin-le",
    "ft: -3.5px;\n  background: var(--ink);\n  border-radius: 2px 2px 0 0;\n}\n.bulb-cell:nth-child(odd) .bulb { transform: rotate(8deg); }\n.bulb-cell:nth-child(even) .bulb { transform: rotate(-8deg); }\n@keyfr",
    "ames twinkle {\n  0%, 100% { filter: brightness(1); opacity: 1; }\n  50% { filter: brightness(.65) saturate(.7); opacity: .72; }\n}\n\n/* ---------- boot ---------- */\n\n.boot { min-height: 70vh; display: g",
    "rid; place-content: center; justify-items: center; gap: 14px; font: 22px var(--hand); color: var(--ink-soft); }\n.boot-ball { width: 44px; height: 44px; border-radius: 50%; background: var(--red); bord",
    "er: var(--line); box-shadow: var(--shadow); animation: bob 1s ease-in-out infinite alternate; }\n@keyframes bob { to { transform: translateY(-10px); } }\n.noscript { text-align: center; padding: 40px; f",
    "ont: 22px var(--hand); }\n\n/* ============================================================\n   Landing\n   ============================================================ */\n\n.landing { overflow-x: hidden; ",
    "}\n\n.night {\n  position: relative;\n  color: var(--cream);\n  background-color: var(--night);\n  background-image:\n    radial-gradient(circle, rgba(255, 245, 227, .7) 1px, transparent 1.5px),\n    radial-g",
    "radient(circle, rgba(255, 245, 227, .35) 1px, transparent 1.5px),\n    var(--grain);\n  background-size: 97px 89px, 53px 61px, auto;\n  background-position: 0 0, 20px 30px, 0 0;\n  border-bottom: 3px soli",
    `d var(--ink);
  overflow: hidden;
}
.night .lights .bulb-cell { background-image: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='44' height='34'><path d='M-1 5 Q22 22 45 5`,
    `' fill='none' stroke='%23071a12' stroke-width='2.5'/></svg>"); }

.snow { position: absolute; inset: 0; pointer-events: none; }
.flake {
  position: absolute;
  top: -12px;
  width: var(--s);
  height`,
    ": var(--s);\n  border-radius: 50%;\n  background: #fff;\n  opacity: .75;\n  animation: fall var(--t) linear var(--d) infinite;\n}\n@keyframes fall {\n  0% { transform: translate(0, -10px); }\n  50% { transfor",
    "m: translate(var(--sway), 50vh); }\n  100% { transform: translate(0, 105vh); }\n}\n\n.hero {\n  position: relative;\n  max-width: var(--page-w);\n  margin: 0 auto;\n  padding: 40px 20px 72px;\n  display: grid;",
    "\n  grid-template-columns: 1.1fr .9fr;\n  gap: 40px;\n  align-items: center;\n}\n\n.hero .kicker { color: var(--gold-soft); }\n\n.logo-xl {\n  position: relative;\n  margin: .62em 0 10px;\n  font: 400 clamp(3.6r",
    "em, 11vw, 7.2rem)/.86 var(--display);\n  letter-spacing: -.01em;\n}\n.logo-word { display: block; }\n.logo-word:first-child { color: var(--cream); text-shadow: 5px 5px 0 var(--red-deep); }\n.logo-word:last",
    "-child { color: var(--red); text-shadow: 5px 5px 0 #06140e; margin-left: .55em; }\n.logo-xl .hat {\n  position: absolute;\n  width: .9em;\n  left: -.22em;\n  top: -.52em;\n  transform: rotate(-16deg);\n  fil",
    "ter: drop-shadow(3px 3px 0 #06140e);\n}\n\n.tagline { margin: 22px 0 8px; font: 30px/1.15 var(--hand); color: var(--gold-soft); }\n.lede { margin: 0 0 26px; max-width: 46ch; font-size: 1.12rem; color: #e8",
    "dcc4; }\n.lede em { color: var(--cream); font-style: normal; background: linear-gradient(transparent 62%, rgba(198, 58, 46, .75) 62%); }\n\n.cta-row { display: flex; flex-wrap: wrap; gap: 14px; }\n.night ",
    ".btn { box-shadow: 4px 4px 0 #06140e; border-color: #06140e; }\n.night .btn:active { box-shadow: 0 0 0 #06140e; }\n\n.welcome-back {\n  display: inline-block;\n  margin-top: 20px;\n  font: 22px var(--hand);",
    "\n  color: var(--gold-soft);\n}\n\n.hero-art { position: relative; height: 590px; }\n.hero-art .tag { position: absolute; width: min(290px, 78%); filter: drop-shadow(5px 5px 0 #06140e); }\n.hero-art .tag:nt",
    "h-child(1) { top: 0; left: 0; --tilt: -6deg; }\n.hero-art .tag:nth-child(2) { top: 168px; right: 0; --tilt: 5deg; }\n.hero-art .tag:nth-child(3) { top: 378px; left: 6%; --tilt: -2deg; }\n.hero-art .tag-i",
    "nner { min-height: 0; color: var(--ink); }\n.hero-art .tag .kicker { color: var(--ink-soft); margin: 0; }\n.hero-art .tag.is-own .tag-inner { padding-bottom: 62px; }\n\n.how {\n  max-width: var(--page-w);\n",
    "  margin: 0 auto;\n  padding: 64px 20px 30px;\n}\n.how-head { text-align: center; margin-bottom: 34px; }\n.how-head .section-title { font-size: clamp(2rem, 5vw, 2.8rem); color: var(--red); text-shadow: 3p",
    "x 3px 0 var(--ink); }\n.how-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 34px 28px; }\n.how-step { position: relative; padding: 26px 22px 22px; background: var(--card); border: var(",
    "--line); border-radius: 18px 18px 18px 4px; box-shadow: var(--shadow-lg); }\n.how-step:nth-child(2) { transform: rotate(1deg) translateY(10px); }\n.how-step:nth-child(3) { transform: rotate(-1deg); }\n.h",
    "ow-num {\n  position: absolute;\n  top: -22px;\n  left: 18px;\n  width: 46px;\n  height: 46px;\n  display: grid;\n  place-items: center;\n  border-radius: 50%;\n  background: var(--gold);\n  border: var(--line)",
    ";\n  font: 26px/1 var(--display);\n  box-shadow: 3px 3px 0 var(--ink);\n}\n.how-step h3 { margin: 12px 0 6px; font: 400 1.6rem/1.1 var(--display); color: var(--pine); }\n.how-step p { margin: 0; color: var",
    "(--ink-soft); }\n.how-rogue {\n  margin: 44px auto 0;\n  max-width: 720px;\n  display: flex;\n  gap: 18px;\n  align-items: center;\n  padding: 18px 22px;\n  border: 2.5px dashed var(--ink);\n  border-radius: 1",
    "6px;\n  background: rgba(255, 250, 240, .6);\n}\n.how-rogue .ico { width: 42px; height: 42px; color: var(--red); }\n.how-rogue p { margin: 0; }\n\n.foot {\n  max-width: var(--page-w);\n  margin: 0 auto;\n  pad",
    "ding: 36px 20px 40px;\n  text-align: center;\n  font: 20px var(--hand);\n  color: var(--ink-soft);\n}\n\n/* ============================================================\n   Sign-in / join\n   ================",
    "============================================ */\n\n.auth-page { min-height: 100vh; }\n.auth-wrap { max-width: 560px; margin: 0 auto; padding: 18px 18px 60px; }\n.back {\n  display: inline-flex;\n  align-ite",
    "ms: center;\n  gap: 4px;\n  margin: 6px 0 18px;\n  padding: 4px 0;\n  border: 0;\n  background: none;\n  font-weight: 700;\n  text-decoration: none;\n  color: var(--ink-soft);\n}\n.back:hover { color: var(--red",
    "); }\n\n.paper-card {\n  position: relative;\n  padding: 30px 26px 26px;\n  background: var(--card);\n  border: var(--line);\n  border-radius: 18px;\n  box-shadow: var(--shadow-lg);\n}\n.paper-card .title { mar",
    "gin-bottom: 6px; }\n.paper-card > .sub { margin-bottom: 22px; }\n.paper-card.has-orn > .orn { margin: -70px auto 10px; display: flex; }\n.paper-card.has-orn { margin-top: 70px; text-align: center; }\n.pap",
    "er-card.has-orn form { text-align: left; }\n.paper-card.has-orn .pin-input { margin: 0 auto; }\n.center { text-align: center; }\n\n.mini-brand {\n  display: inline-block;\n  font: 28px/1 var(--display);\n  c",
    "olor: var(--red);\n  text-shadow: 2px 2px 0 var(--ink);\n  text-decoration: none;\n  margin: 8px 0 22px;\n}\n\n.who { display: grid; grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); gap: 12px; ",
    "margin: 18px 0 22px; }\n.who-btn {\n  display: grid;\n  justify-items: center;\n  gap: 6px;\n  padding: 14px 8px 12px;\n  border: 2px solid transparent;\n  border-radius: 14px;\n  background: transparent;\n  f",
    "ont: 22px/1.1 var(--hand);\n}\n.who-btn:hover { border-color: var(--ink); background: var(--paper); }\n.who-btn:hover .orn { animation: swing .9s ease-in-out; }\n.divider { display: flex; align-items: cen",
    "ter; gap: 12px; margin: 6px 0 16px; font: 700 12px var(--mono); letter-spacing: .14em; text-transform: uppercase; color: var(--ink-soft); }\n.divider::before, .divider::after { content: ''; flex: 1; bo",
    "rder-top: 2px dashed rgba(43, 29, 22, .3); }\n\n/* ============================================================\n   App shell\n   ============================================================ */\n\n.shell { ",
    "min-height: 100vh; display: flex; flex-direction: column; }\n\n.topbar {\n  max-width: var(--page-w);\n  width: 100%;\n  margin: 0 auto;\n  padding: 2px 20px 0;\n  display: flex;\n  align-items: center;\n  gap",
    ": 16px;\n}\n.brand {\n  font: 30px/1 var(--display);\n  color: var(--red);\n  text-shadow: 2px 2px 0 var(--ink);\n  text-decoration: none;\n  white-space: nowrap;\n}\n.fam-name {\n  position: relative;\n  paddin",
    "g: 5px 14px 5px 12px;\n  background: var(--pine);\n  color: var(--cream);\n  font: 700 13px/1.2 var(--mono);\n  letter-spacing: .08em;\n  text-transform: uppercase;\n  border: 2px solid var(--ink);\n  clip-p",
    "ath: polygon(0 0, 100% 0, calc(100% - 8px) 50%, 100% 100%, 0 100%);\n  max-width: 260px;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n}\n\n.nav { margin-left: auto; display: flex",
    "; gap: 6px; }\n.nav-link {\n  display: inline-flex;\n  align-items: center;\n  gap: 7px;\n  padding: 9px 13px;\n  border: 2px solid transparent;\n  border-radius: 12px;\n  font-weight: 700;\n  text-decoration:",
    " none;\n  color: var(--ink-soft);\n}\n.nav-link:hover { color: var(--ink); border-color: var(--ink); background: var(--card); }\n.nav-link.is-on { color: var(--cream); background: var(--ink); border-color",
    ": var(--ink); }\n\n.page {\n  flex: 1;\n  width: 100%;\n  max-width: var(--page-w);\n  margin: 0 auto;\n  padding: 18px 20px 40px;\n}\n.shell .foot { padding-top: 10px; }\n\n/* ==================================",
    "==========================\n   Ornaments (member avatars)\n   ============================================================ */\n\n.orn { --s: 52px; display: inline-flex; flex-direction: column; align-items",
    ": center; width: var(--s); flex: none; }\n.orn-sm { --s: 34px; }\n.orn-md { --s: 54px; }\n.orn-lg { --s: 78px; }\n.orn-xl { --s: 108px; }\n.orn-cap {\n  position: relative;\n  z-index: 1;\n  width: calc(var(-",
    "-s) * .3);\n  height: calc(var(--s) * .17);\n  margin-bottom: -3px;\n  background: repeating-linear-gradient(90deg, var(--gold) 0 3px, #b97d14 3px 5px);\n  border: 2px solid var(--ink);\n  border-radius: 3",
    "px 3px 1px 1px;\n}\n.orn-cap::before {\n  content: '';\n  position: absolute;\n  left: 50%;\n  bottom: 100%;\n  width: calc(var(--s) * .14);\n  height: calc(var(--s) * .12);\n  margin-left: calc(var(--s) * -.0",
    "7);\n  border: 2px solid var(--ink);\n  border-bottom: 0;\n  border-radius: 50% 50% 0 0;\n}\n.orn-ball {\n  position: relative;\n  width: var(--s);\n  height: var(--s);\n  display: grid;\n  place-items: center;",
    "\n  border-radius: 50%;\n  border: 2.5px solid var(--ink);\n  background:\n    radial-gradient(circle at 30% 27%, rgba(255, 255, 255, .62) 0 8%, rgba(255, 255, 255, 0) 9%),\n    radial-gradient(circle at 7",
    "2% 82%, rgba(0, 0, 0, .2), transparent 55%),\n    var(--c);\n  box-shadow: 3px 3px 0 var(--ink);\n}\n.orn-sm .orn-ball { border-width: 2px; box-shadow: 2px 2px 0 var(--ink); }\n.orn-initial {\n  font: calc(",
    "var(--s) * .47)/1 var(--display);\n  color: var(--cream);\n  text-shadow: 2px 2px 0 rgba(0, 0, 0, .28);\n  transform: translateY(5%);\n}\n.orn.is-you .orn-ball::after {\n  content: '\u2605';\n  position: absolute",
    ";\n  right: -6%;\n  top: -4%;\n  width: 36%;\n  height: 36%;\n  display: grid;\n  place-items: center;\n  border-radius: 50%;\n  background: var(--gold);\n  border: 2px solid var(--ink);\n  font-size: calc(var(",
    "--s) * .2);\n  line-height: 1;\n  color: var(--ink);\n}\n@keyframes swing {\n  0% { transform: rotate(0); }\n  25% { transform: rotate(7deg); }\n  55% { transform: rotate(-5deg); }\n  80% { transform: rotate(",
    "2deg); }\n  100% { transform: rotate(0); }\n}\n\n/* ============================================================\n   Workshop\n   ============================================================ */\n\n.hello { di",
    "splay: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 18px 30px; margin: 4px 0 18px; }\n.hello-hi { margin: 0; font-size: 28px; color: var(--pine); transform: rotate(-",
    "2deg); display: inline-block; }\n\n.ticket-wrap {\n  filter: drop-shadow(2px 0 0 var(--ink)) drop-shadow(-2px 0 0 var(--ink)) drop-shadow(0 2px 0 var(--ink)) drop-shadow(0 -2px 0 var(--ink)) drop-shadow(",
    "4px 4px 0 var(--ink));\n  transform: rotate(2deg);\n}\n.ticket {\n  display: grid;\n  justify-items: center;\n  padding: 14px 38px 10px;\n  background: var(--red);\n  color: var(--cream);\n  -webkit-mask: radi",
    "al-gradient(circle at 0 50%, #0000 13px, #000 14px) left / 51% 100% no-repeat, radial-gradient(circle at 100% 50%, #0000 13px, #000 14px) right / 51% 100% no-repeat;\n  mask: radial-gradient(circle at ",
    "0 50%, #0000 13px, #000 14px) left / 51% 100% no-repeat, radial-gradient(circle at 100% 50%, #0000 13px, #000 14px) right / 51% 100% no-repeat;\n}\n.ticket-num { font: 60px/.95 var(--display); text-shad",
    "ow: 3px 3px 0 var(--red-deep); }\n.ticket-label { font: 700 13px/1.2 var(--mono); letter-spacing: .14em; text-transform: uppercase; margin-top: 4px; }\n.ticket-stub { margin-top: 8px; padding-top: 6px; ",
    "border-top: 2px dashed rgba(255, 245, 227, .55); font: 700 10.5px/1 var(--mono); letter-spacing: .2em; opacity: .85; }\n\n.garland {\n  --row: 236px;\n  position: relative;\n  margin: 8px -20px 26px;\n  pad",
    `ding: 0 12px;
}
.hangers {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  background-image: url("data:image/svg+xml;utf8,<svg xmlns='ht`,
    "tp://www.w3.org/2000/svg' width='150' height='236'><path d='M-2 6 Q37 26 75 12 T152 6' fill='none' stroke='%231e5640' stroke-width='7' stroke-linecap='round'/><path d='M-2 6 Q37 26 75 12 T152 6' fill=",
    "'none' stroke='%23123828' stroke-width='2' stroke-dasharray='2 7' stroke-linecap='round'/><circle cx='37' cy='17' r='4' fill='%23c63a2e' stroke='%232b1d16' stroke-width='1.5'/><circle cx='112' cy='10'",
    ` r='4' fill='%23e0a12f' stroke='%232b1d16' stroke-width='1.5'/></svg>");
  background-size: 150px var(--row);
  background-repeat: repeat;
}
.hanger { width: 150px; height: var(--row); display: flex; `,
    "justify-content: center; }\n.hang-link {\n  display: flex;\n  flex-direction: column;\n  align-items: center;\n  padding-top: 12px;\n  text-decoration: none;\n  transform-origin: 50% 0;\n  -webkit-tap-highlig",
    "ht-color: transparent;\n}\n.hang-link:hover,\n.hang-link:focus-visible { animation: swing 1s ease-in-out; }\n.hang-string { width: 2px; height: var(--drop, 30px); background: var(--ink); }\n.hang-name {\n  ",
    "margin-top: 8px;\n  font: 24px/1 var(--hand);\n  max-width: 140px;\n  text-align: center;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n}\n.hang-meta {\n  margin-top: 4px;\n  padding",
    ": 2px 8px;\n  background: var(--card);\n  border: 1.5px solid var(--ink);\n  border-radius: 4px;\n  font: 700 10.5px/1.3 var(--mono);\n  letter-spacing: 0;\n  text-align: center;\n  max-width: 146px;\n}\n.hang",
    "-meta.is-open { background: var(--gold-soft); }\n.hang-meta.is-done { background: var(--pine); color: var(--cream); }\n.hang-flag { margin-top: 4px; font: 16px var(--hand); color: var(--ink-soft); }\n\n.i",
    "nvite-nudge {\n  display: flex;\n  flex-wrap: wrap;\n  align-items: center;\n  gap: 14px 22px;\n  margin: -6px auto 30px;\n  max-width: 760px;\n  padding: 18px 22px;\n  background: var(--gold-soft);\n  border:",
    " var(--line);\n  border-radius: 16px;\n  box-shadow: var(--shadow);\n}\n.invite-nudge p { margin: 0; flex: 1 1 260px; }\n.invite-nudge b { font-family: var(--mono); letter-spacing: .06em; }\n\n.duo { display",
    ": grid; grid-template-columns: 1fr 1.25fr; gap: 26px; align-items: start; }\n\n.panel {\n  position: relative;\n  padding: 22px 22px 20px;\n  background: var(--card);\n  border: var(--line);\n  border-radius",
    ": 16px;\n  box-shadow: var(--shadow-lg);\n}\n.panel-title { display: flex; align-items: center; gap: 10px; margin: 0 0 4px; font: 400 1.6rem/1.1 var(--display); color: var(--pine); }\n.panel-title .ico { ",
    "width: 28px; height: 28px; color: var(--red); }\n.panel-sub { margin: 0 0 12px; font-size: .92rem; color: var(--ink-soft); }\n\n.sleigh-stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: ",
    "8px; margin: 14px 0 12px; }\n.sleigh-stats > div { display: grid; padding: 10px 8px; border: 2px dashed rgba(43, 29, 22, .35); border-radius: 10px; text-align: center; }\n.sleigh-stats b { font: 30px/1 ",
    "var(--display); color: var(--red); }\n.sleigh-stats span { font: 700 11px/1.3 var(--mono); letter-spacing: .08em; text-transform: uppercase; color: var(--ink-soft); margin-top: 4px; }\n.panel-sleigh .bt",
    "n { margin-top: 14px; }\n\n.cane {\n  height: 20px;\n  border: var(--line);\n  border-radius: 999px;\n  background: #fffdf7;\n  overflow: hidden;\n}\n.cane > span {\n  display: block;\n  height: 100%;\n  min-widt",
    "h: 0;\n  background: repeating-linear-gradient(-45deg, var(--red) 0 10px, var(--cream) 10px 20px);\n  border-right: 2.5px solid var(--ink);\n  transition: width .6s cubic-bezier(.3, 1.4, .5, 1);\n}\n.cane ",
    '> span[style*="width:0%"] { border-right: 0; }\n\n.gossip { list-style: none; margin: 0; padding: 0; max-height: 420px; overflow: auto; }\n.gossip-line {\n  display: grid;\n  grid-template-columns: 14px 1f',
    "r auto;\n  gap: 10px;\n  align-items: baseline;\n  padding: 9px 2px;\n  border-bottom: 1.5px dashed rgba(43, 29, 22, .2);\n  font-size: .97rem;\n}\n.gossip-line:last-child { border-bottom: 0; }\n.gossip-line ",
    ".dot { width: 10px; height: 10px; border-radius: 50%; border: 2px solid var(--ink); background: var(--gold); transform: translateY(1px); }\n.gossip-dibs .dot, .gossip-chipin .dot { background: var(--re",
    "d); }\n.gossip-bought .dot, .gossip-wrapped .dot { background: var(--pine); }\n.gossip-surprise .dot { background: var(--frost); }\n.gossip-line time { font: 700 11px var(--mono); color: var(--ink-soft);",
    " white-space: nowrap; }\n\n/* ============================================================\n   Lists & gift tags\n   ============================================================ */\n\n.list-head { display: ",
    "flex; align-items: center; gap: 22px; margin: 0 0 24px; }\n.list-head .orn { margin-top: 10px; }\n\n.shield {\n  display: flex;\n  gap: 18px;\n  align-items: center;\n  margin: 0 0 26px;\n  padding: 16px 20px",
    ";\n  background: var(--pine);\n  color: var(--cream);\n  border: var(--line);\n  border-radius: 16px;\n  box-shadow: var(--shadow);\n}\n.shield-art { width: 54px; flex: none; }\n.shield b { font: 400 1.35rem/",
    "1.1 var(--display); display: block; margin-bottom: 2px; color: var(--gold-soft); }\n.shield p { margin: 0; }\n\n.managed-note {\n  margin: 0 0 22px;\n  padding: 12px 16px;\n  border: 2px dashed var(--ink);\n",
    "  border-radius: 12px;\n  background: rgba(255, 250, 240, .7);\n}\n\n.list-tools { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin: 0 0 20px; }\n\n.tag",
    "s {\n  display: grid;\n  grid-template-columns: repeat(auto-fill, minmax(268px, 1fr));\n  gap: 34px 26px;\n  align-items: start;\n  margin: 0 0 40px;\n  padding-top: 8px;\n}\n\n/* the tag: notched shape drawn ",
    "with two clip-paths, shadow via drop-shadow */\n.tag {\n  --n: 24px;\n  position: relative;\n  transform: rotate(var(--tilt, 0deg));\n  filter: drop-shadow(5px 5px 0 var(--ink));\n  transition: transform .2",
    "s ease;\n}\n.tags .tag:hover { transform: rotate(0deg) translateY(-3px); }\n.tag-shape {\n  height: 100%;\n  padding: 2.5px;\n  background: var(--ink);\n  clip-path: polygon(var(--n) 0, calc(100% - var(--n))",
    " 0, 100% var(--n), 100% 100%, 0 100%, 0 var(--n));\n}\n.tag-inner {\n  position: relative;\n  height: 100%;\n  min-height: 190px;\n  display: flex;\n  flex-direction: column;\n  gap: 10px;\n  padding: 40px 20p",
    "x 16px;\n  color: var(--ink);\n  background: var(--card);\n  clip-path: polygon(calc(var(--n) - 1.5px) 0, calc(100% - var(--n) + 1.5px) 0, 100% calc(var(--n) - 1.5px), 100% 100%, 0 100%, 0 calc(var(--n) ",
    "- 1.5px));\n}\n.tag-inner::before {\n  content: '';\n  position: absolute;\n  inset: 7px;\n  border: 1.5px dashed rgba(43, 29, 22, .22);\n  clip-path: inherit;\n  pointer-events: none;\n}\n.tag-hole {\n  positio",
    "n: absolute;\n  top: 12px;\n  left: 50%;\n  width: 17px;\n  height: 17px;\n  margin-left: -8.5px;\n  border-radius: 50%;\n  background: var(--paper);\n  border: 2.5px solid var(--ink);\n  box-shadow: inset 2px",
    " 2px 0 rgba(0, 0, 0, .12);\n}\n.tag-string {\n  position: absolute;\n  z-index: 2;\n  top: -16px;\n  left: 50%;\n  width: 34px;\n  height: 36px;\n  margin-left: -4px;\n  pointer-events: none;\n}\n.tag.is-taken .t",
    "ag-inner { background: #f3ead6; }\n.tag.is-mine .tag-inner { background: #eef4ea; }\n\n.tag-title { margin: 0; font-size: 1.18rem; line-height: 1.25; overflow-wrap: anywhere; padding-right: 8px; }\n.tag.i",
    "s-taken .tag-title { padding-right: 84px; }\n.tag-meta { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }\n.tag-notes { margin: 0; font: 20px/1.25 var(--hand); color: #4a3a30; white-spac",
    "e: pre-line; overflow-wrap: anywhere; }\n.tag-link {\n  align-self: flex-start;\n  display: inline-flex;\n  align-items: center;\n  gap: 6px;\n  font-weight: 700;\n  font-size: .92rem;\n  color: var(--frost);",
    "\n  text-underline-offset: 3px;\n  max-width: 100%;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n}\n.tag-foot { margin-top: auto; padding-top: 10px; display: flex; flex-wrap: wra",
    "p; align-items: center; gap: 8px 10px; }\n.tag-foot .spacer { flex: 1; }\n\n.want { display: inline-flex; align-items: center; gap: 1px; color: var(--gold); }\n.want .ico { width: 17px; height: 17px; stro",
    "ke: var(--ink); stroke-width: 1.6; }\n.want span { margin-left: 6px; font: 700 12px var(--mono); color: var(--ink-soft); letter-spacing: .04em; text-transform: uppercase; }\n.want-3 span { color: var(--",
    "red); }\n\n.claim-who { font-size: .93rem; line-height: 1.3; }\n.claim-who b { font-family: var(--hand); font-size: 1.25rem; font-weight: 400; }\n\n/* rubber stamp */\n.stamp {\n  position: absolute;\n  z-ind",
    "ex: 3;\n  top: 30px;\n  right: -12px;\n  padding: 7px 10px 5px;\n  transform: rotate(11deg);\n  font: 700 15px/1 var(--mono);\n  letter-spacing: .13em;\n  text-transform: uppercase;\n  color: var(--red);\n  bo",
    "rder: 3px solid currentColor;\n  border-radius: 7px;\n  box-shadow: inset 0 0 0 2px #fffaf0, inset 0 0 0 3.5px currentColor;\n  background: rgba(255, 250, 240, .82);\n  pointer-events: none;\n  -webkit-mas",
    `k-image: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='120' height='60'><filter id='g'><feTurbulence type='fractalNoise' baseFrequency='.7' numOctaves='3' seed='4'/><feCo`,
    `lorMatrix values='0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 -2.2 2.1'/></filter><rect width='100%' height='100%' filter='url(%23g)'/></svg>");
  mask-image: url("data:image/svg+xml;utf8,<svg xmlns='http:`,
    "//www.w3.org/2000/svg' width='120' height='60'><filter id='g'><feTurbulence type='fractalNoise' baseFrequency='.7' numOctaves='3' seed='4'/><feColorMatrix values='0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 ",
    `0 -2.2 2.1'/></filter><rect width='100%' height='100%' filter='url(%23g)'/></svg>");
}
.stamp.is-mine { color: var(--pine); }
.stamp.is-wrapped { color: var(--frost); }
.tag.just-stamped .stamp { anim`,
    "ation: thunk .45s cubic-bezier(.2, 1.6, .4, 1) both; }\n@keyframes thunk {\n  0% { transform: rotate(-12deg) scale(2.6); opacity: 0; }\n  60% { opacity: 1; }\n  100% { transform: rotate(11deg) scale(1); o",
    "pacity: 1; }\n}\n\n/* wax seal on your own wishes */\n.seal {\n  position: absolute;\n  z-index: 3;\n  right: 14px;\n  bottom: 14px;\n  width: 52px;\n  height: 50px;\n  display: grid;\n  place-items: center;\n  bo",
    "rder-radius: 52% 46% 50% 48% / 48% 52% 46% 54%;\n  background: radial-gradient(circle at 34% 30%, #e46155, #a3281f 72%);\n  border: 2.5px solid var(--ink);\n  transform: rotate(-12deg);\n  box-shadow: 2px",
    " 2px 0 var(--ink);\n}\n.seal span {\n  width: 36px;\n  height: 36px;\n  display: grid;\n  place-items: center;\n  border-radius: 50%;\n  border: 1.5px solid rgba(255, 214, 196, .55);\n  font: 17px/1 var(--hand",
    ");\n  color: #ffd9c9;\n}\n.tag.is-own .tag-foot { padding-right: 60px; }\n\n/* status stepper */\n.stepper { display: inline-flex; border: 2px solid var(--ink); border-radius: 999px; overflow: hidden; backg",
    "round: var(--card); box-shadow: 2px 2px 0 var(--ink); }\n.step {\n  padding: 6px 11px;\n  border: 0;\n  border-left: 2px solid var(--ink);\n  background: transparent;\n  font: 700 12.5px/1.2 var(--body);\n  ",
    "color: var(--ink-soft);\n}\n.step:first-child { border-left: 0; }\n.step:hover { background: var(--gold-soft); color: var(--ink); }\n.step.on { background: var(--pine); color: var(--cream); }\n\n.heads-up {",
    "\n  display: flex;\n  gap: 8px;\n  align-items: flex-start;\n  margin: 0;\n  padding: 8px 10px;\n  background: var(--gold-soft);\n  border: 2px solid var(--ink);\n  border-radius: 8px;\n  font-size: .88rem;\n  ",
    "line-height: 1.3;\n}\n.heads-up .ico { color: var(--red-deep); margin-top: 1px; }\n.heads-up button { margin-left: auto; padding: 0 4px; white-space: nowrap; border: 0; background: none; font-weight: 700",
    "; text-decoration: underline; font-size: .85rem; }\n\n/* add-wish */\n.add-wish-btn {\n  display: flex;\n  align-items: center;\n  justify-content: center;\n  gap: 10px;\n  width: 100%;\n  min-height: 210px;\n ",
    " border: 3px dashed var(--ink);\n  border-radius: 16px;\n  background: rgba(255, 250, 240, .45);\n  font: 26px/1.1 var(--hand);\n  color: var(--ink-soft);\n  transition: background .15s, color .15s, transf",
    "orm .15s;\n}\n.add-wish-btn:hover { background: var(--card); color: var(--red); transform: rotate(-1deg); }\n.add-wish-btn .ico { width: 30px; height: 30px; }\n\n.tag-form .tag-inner { min-height: 0; paddi",
    "ng-bottom: 20px; }\n.tag-form-title { margin: 0 0 4px; font-size: 26px; color: var(--pine); text-align: center; }\n.tags .tag.tag-form:hover { transform: none; }\n.tags > .tag-form { grid-column: span 2;",
    " }\n\n/* surprises */\n.surprises {\n  margin: 10px 0 30px;\n  padding: 24px 22px;\n  border: 3px dashed var(--ink);\n  border-radius: 18px;\n  background: rgba(255, 250, 240, .55);\n}\n.surprises-head { margin",
    "-bottom: 14px; }\n.surprise-list { list-style: none; margin: 0 0 16px; padding: 0; display: grid; gap: 10px; }\n.surprise {\n  display: grid;\n  grid-template-columns: auto 1fr auto;\n  align-items: center",
    ";\n  gap: 12px;\n  padding: 12px 14px;\n  background: var(--card);\n  border: 2px solid var(--ink);\n  border-radius: 12px;\n  box-shadow: 3px 3px 0 var(--ink);\n}\n.surprise.is-mine { background: #eef4ea; }\n",
    ".surprise-bow { width: 38px; height: 38px; display: grid; place-items: center; border-radius: 50%; background: var(--frost); color: var(--cream); border: 2px solid var(--ink); }\n.surprise-main { displ",
    "ay: grid; gap: 3px; min-width: 0; }\n.surprise-main b { overflow-wrap: anywhere; }\n.surprise-by { font-size: .9rem; color: var(--ink-soft); }\n.surprise-actions { display: flex; align-items: center; gap",
    ": 6px; flex-wrap: wrap; justify-content: flex-end; }\n.surprise-form { display: grid; grid-template-columns: 1fr 130px auto; gap: 10px; }\n\n/* ===========================================================",
    "=\n   Sleigh\n   ============================================================ */\n\n.sleigh-art { width: 120px; flex: none; }\n.stats-bar { display: grid; grid-template-columns: repeat(3, 1fr) 1.4fr; gap: ",
    "14px; align-items: center; margin: 0 0 28px; padding: 16px 18px; background: var(--card); border: var(--line); border-radius: 16px; box-shadow: var(--shadow); }\n.stat { display: grid; }\n.stat b { font",
    ": 34px/1 var(--display); color: var(--red); }\n.stat span { font: 700 11.5px/1.3 var(--mono); letter-spacing: .08em; text-transform: uppercase; color: var(--ink-soft); margin-top: 4px; }\n\n.sleigh-group",
    " { margin: 0 0 26px; }\n.sleigh-group-head { display: flex; align-items: center; gap: 12px; margin-bottom: 10px; }\n.sleigh-group-head h2 { margin: 0; font: 400 1.5rem/1 var(--display); color: var(--pin",
    "e); }\n.sleigh-group-head a { margin-left: auto; font-weight: 700; font-size: .92rem; color: var(--ink-soft); }\n.sleigh-rows { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; }\n.slei",
    "gh-row {\n  display: grid;\n  grid-template-columns: 1fr auto;\n  align-items: center;\n  gap: 10px 16px;\n  padding: 14px 16px;\n  background: var(--card);\n  border: 2px solid var(--ink);\n  border-radius: ",
    "12px;\n  box-shadow: 3px 3px 0 var(--ink);\n}\n.sleigh-row.status-wrapped { background: #eef4ea; }\n.sleigh-row.status-wrapped .sleigh-row-title { text-decoration: line-through; text-decoration-color: var",
    "(--pine); text-decoration-thickness: 2px; }\n.sleigh-row-main { display: grid; gap: 4px; min-width: 0; }\n.sleigh-row-title { font-size: 1.08rem; overflow-wrap: anywhere; }\n.sleigh-row-meta { font-size:",
    " .9rem; color: var(--ink-soft); }\n.sleigh-row-actions { display: flex; align-items: center; gap: 6px; }\n.sleigh-row .heads-up { margin-top: 4px; }\n\n/* =================================================",
    "===========\n   Family\n   ============================================================ */\n\n.fam-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 26px; align-items: start; }\n.fam-grid .panel-w",
    "ide { grid-column: 1 / -1; }\n\n.code-ticket {\n  display: grid;\n  justify-items: center;\n  gap: 4px;\n  margin: 16px 0 6px;\n  padding: 16px;\n  background: var(--paper);\n  border: 2.5px dashed var(--ink);",
    "\n  border-radius: 12px;\n}\n.code-label { font: 700 11px var(--mono); letter-spacing: .2em; text-transform: uppercase; color: var(--ink-soft); }\n.code { font: 700 clamp(1.6rem, 5vw, 2.3rem)/1.1 var(--mo",
    "no); letter-spacing: .08em; color: var(--red); user-select: all; }\n\n.roster-list { list-style: none; margin: 10px 0 14px; padding: 0; }\n.roster-row { display: flex; flex-wrap: wrap; align-items: cente",
    "r; gap: 8px 12px; padding: 10px 0; border-bottom: 1.5px dashed rgba(43, 29, 22, .22); }\n.roster-row:last-child { border-bottom: 0; }\n.roster-name { font: 22px/1 var(--hand); }\n.role { padding: 1px 7px",
    "; border: 1.5px solid var(--ink); border-radius: 4px; font: 700 10.5px/1.4 var(--mono); letter-spacing: .08em; text-transform: uppercase; background: var(--gold-soft); }\n.role-pine { background: var(-",
    "-pine); color: var(--cream); }\n.roster-actions { margin-left: auto; display: flex; flex-wrap: wrap; gap: 2px; }\n.roster-actions .btn-ghost { font-size: .85rem; padding: .3em .45em; }\n.add-managed { ma",
    "rgin-top: 6px; padding-top: 12px; border-top: 2px dashed rgba(43, 29, 22, .25); }\n.add-managed form, .panel details form { margin-top: 12px; }\n.panel details { margin: 14px 0; }\n\n/* ==================",
    "==========================================\n   Toasts, confetti, dialog\n   ============================================================ */\n\n#toasts {\n  position: fixed;\n  z-index: 50;\n  left: 50%;\n  bo",
    "ttom: 22px;\n  transform: translateX(-50%);\n  display: grid;\n  gap: 10px;\n  width: min(440px, calc(100vw - 32px));\n  pointer-events: none;\n}\n.toast {\n  padding: 13px 16px;\n  background: var(--card);\n  ",
    "border: var(--line);\n  border-radius: 12px;\n  box-shadow: var(--shadow);\n  font-weight: 700;\n  transform: translateY(20px) rotate(-1deg);\n  opacity: 0;\n  transition: transform .3s cubic-bezier(.2, 1.4",
    ", .4, 1), opacity .25s;\n}\n.toast.in { transform: translateY(0) rotate(-1deg); opacity: 1; }\n.toast-error { background: var(--red); color: var(--cream); }\n.toast-ok::before { content: '\u2713 '; color: var(",
    "--pine); }\n\n.confetti {\n  position: fixed;\n  z-index: 60;\n  width: 9px;\n  height: 13px;\n  background: var(--k);\n  border: 1.5px solid var(--ink);\n  pointer-events: none;\n}\n.confetti.is-star { width: 1",
    "4px; height: 14px; border: 0; background: var(--k); clip-path: polygon(50% 0, 61% 35%, 98% 35%, 68% 57%, 79% 91%, 50% 70%, 21% 91%, 32% 57%, 2% 35%, 39% 35%); }\n\ndialog {\n  padding: 0;\n  border: 0;\n  ",
    "background: transparent;\n  max-width: min(440px, calc(100vw - 32px));\n}\ndialog::backdrop { background: rgba(18, 12, 8, .5); }\n.dlg { padding: 24px; background: var(--card); border: var(--line); border",
    "-radius: 16px; box-shadow: var(--shadow-lg); }\n.dlg-title { margin: 0 0 8px; font: 400 1.6rem/1.1 var(--display); color: var(--red); }\n.dlg p { margin: 0 0 18px; color: var(--ink-soft); }\n.dlg-actions",
    " { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 10px; }\n\n/* ============================================================\n   Responsive\n   ===========================================",
    "================= */\n\n@media (max-width: 900px) {\n  .hero { grid-template-columns: 1fr; padding-bottom: 48px; }\n  .hero-art { height: 590px; max-width: 460px; width: 100%; margin: 0 auto; }\n  .how-gri",
    "d { grid-template-columns: 1fr; max-width: 520px; margin: 0 auto; }\n  .how-step:nth-child(2) { transform: rotate(1deg); }\n  .duo, .fam-grid { grid-template-columns: 1fr; }\n  .stats-bar { grid-template",
    "-columns: repeat(3, 1fr); }\n  .stats-bar .cane { grid-column: 1 / -1; }\n  .tags > .tag-form { grid-column: auto; }\n}\n\n@media (max-width: 760px) {\n  body { font-size: 16.5px; }\n  .topbar { padding: 0 1",
    "6px; gap: 10px; }\n  .brand { font-size: 25px; }\n  .fam-name { margin-left: auto; max-width: 52vw; font-size: 11.5px; }\n  .nav {\n    position: fixed;\n    z-index: 40;\n    left: 0;\n    right: 0;\n    bot",
    "tom: 0;\n    margin: 0;\n    gap: 0;\n    justify-content: space-around;\n    padding: 6px 6px calc(6px + env(safe-area-inset-bottom));\n    background: var(--card);\n    border-top: var(--line);\n    box-sh",
    "adow: 0 -3px 0 rgba(43, 29, 22, .08);\n  }\n  .nav-link { flex: 1; flex-direction: column; gap: 2px; padding: 6px 2px; font-size: 12px; border-radius: 10px; }\n  .nav-link .ico { width: 24px; height: 24p",
    "x; }\n  .page { padding: 12px 16px 110px; }\n  .shell .foot { padding-bottom: 100px; }\n  #toasts { bottom: calc(86px + env(safe-area-inset-bottom)); }\n  .garland { --row: 214px; margin-inline: -16px; pa",
    "dding: 0; }\n  .hanger { width: 122px; }\n  .hangers { background-size: 122px var(--row); }\n  .hang-name { font-size: 21px; max-width: 116px; }\n  .hang-meta { font-size: 10.5px; max-width: 116px; }\n  .o",
    "rn-lg { --s: 66px; }\n  .ticket { padding: 12px 30px 8px; }\n  .ticket-num { font-size: 48px; }\n  .list-head { gap: 16px; }\n  .list-head .orn-xl { --s: 76px; }\n  .tags { grid-template-columns: 1fr; gap:",
    " 30px; }\n  .surprise-form { grid-template-columns: 1fr 1fr; }\n  .surprise-form input:first-child { grid-column: 1 / -1; }\n  .surprise { grid-template-columns: auto 1fr; }\n  .surprise-actions { grid-co",
    "lumn: 1 / -1; justify-content: flex-start; }\n  .sleigh-row { grid-template-columns: 1fr; }\n  .sleigh-art { width: 84px; }\n  .stats-bar { padding: 14px; gap: 10px; }\n  .stat b { font-size: 26px; }\n  .p",
    "aper-card { padding: 26px 18px 20px; }\n  .hero { padding-top: 18px; gap: 20px; }\n  .hero-art { height: 620px; }\n  .hero-art .tag { width: min(270px, 84%); }\n  .hero-art .tag:nth-child(2) { top: 200px;",
    " }\n  .hero-art .tag:nth-child(3) { top: 410px; left: 2%; }\n  .how-rogue { flex-direction: column; text-align: center; }\n}\n\n@media (max-width: 380px) {\n  .hanger { width: 106px; }\n  .hangers { backgrou",
    "nd-size: 106px var(--row); }\n  .orn-lg { --s: 58px; }\n  .step { padding: 6px 8px; }\n}\n\n@media (prefers-reduced-motion: reduce) {\n  *, *::before, *::after { animation-duration: .01ms !important; animat",
    "ion-iteration-count: 1 !important; transition-duration: .01ms !important; }\n  .snow { display: none; }\n}\n"
  ].join(""),
  "/favicon.svg": [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">\n  <rect x="24" y="4" width="16" height="10" rx="2" fill="#e0a12f" stroke="#2b1d16" stroke-width="3"/>\n  <circle cx="32" cy="38" r="23" fill',
    '="#c63a2e" stroke="#2b1d16" stroke-width="3"/>\n  <path d="M11 34 Q32 44 53 34" fill="none" stroke="#fffaf0" stroke-width="4" stroke-linecap="round"/>\n  <circle cx="23" cy="28" r="4" fill="#fffaf0" opa',
    'city=".7"/>\n</svg>\n'
  ].join(""),
  "/index.html": [
    '<!doctype html>\n<html lang="en">\n<head>\n  <meta charset="utf-8">\n  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n  <title>Family Santa</title>\n  <meta name="',
    `description" content="The family Christmas wish list that keeps a secret. Call dibs on gifts so nobody doubles up, and never see what's coming for you.">
  <meta name="theme-color" content="#c63a2e">
`,
    '  <link rel="icon" href="/favicon.svg" type="image/svg+xml">\n  <link rel="manifest" href="/manifest.webmanifest">\n  <link rel="preconnect" href="https://fonts.googleapis.com">\n  <link rel="preconnect"',
    ' href="https://fonts.gstatic.com" crossorigin>\n  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Atkinson+Hyperlegible:ital,wght@0,400;0,700;1,400&family=Courier+Prime:wght@700&f',
    'amily=Gochi+Hand&family=Shrikhand&display=swap">\n  <link rel="stylesheet" href="/css/styles.css">\n  <script type="module" src="/js/app.js"></script>\n</head>\n<body>\n  <div id="app" aria-live="polite">\n',
    '    <div class="boot">\n      <span class="boot-ball"></span>\n      <p>Warming up the workshop\u2026</p>\n    </div>\n  </div>\n  <div id="toasts" aria-live="assertive"></div>\n  <dialog id="dialog"></dialog>\n ',
    ' <noscript><p class="noscript">Family Santa needs JavaScript turned on. Even elves use it.</p></noscript>\n</body>\n</html>\n'
  ].join(""),
  "/js/api.js": [
    "export class ApiError extends Error {\n  constructor(message, status) {\n    super(message);\n    this.status = status;\n  }\n}\n\nexport async function api(method, path, body) {\n  const opts = { method, cre",
    "dentials: 'same-origin', headers: {} };\n  if (method !== 'GET') {\n    opts.headers['Content-Type'] = 'application/json';\n    opts.body = JSON.stringify(body || {});\n  }\n  let res;\n  try {\n    res = aw",
    'ait fetch(`/api${path}`, opts);\n  } catch {\n    throw new ApiError("Can\'t reach the North Pole. Check your connection?", 0);\n  }\n  let data = null;\n  try {\n    data = await res.json();\n  } catch {\n   ',
    " /* empty */\n  }\n  if (!res.ok) throw new ApiError(data?.error || 'Something went sideways. Try again?', res.status);\n  return data;\n}\n\nexport const get = (p) => api('GET', p);\nexport const post = (p,",
    " b) => api('POST', p, b);\nexport const patch = (p, b) => api('PATCH', p, b);\nexport const del = (p) => api('DELETE', p);\n"
  ].join(""),
  "/js/app.js": [
    "import { get, post, patch, del } from './api.js';\nimport {\n  html, raw, COLORS, colorOf, possessive, money, host, timeAgo, sleepsUntilChristmas, tilt,\n  icons, ornament, lights, santaHat, shieldArt, w",
    "axSeal, toast, confetti, confirmDialog, askPin,\n} from './ui.js';\n\nconst app = document.getElementById('app');\n\nconst WANT = { 1: 'Nice to have', 2: 'Would love', 3: 'Santa, please!' };\nconst STATUS =",
    " { dibs: 'Called dibs', bought: 'Bought', wrapped: 'Wrapped' };\nconst STEP = { dibs: 'Dibs', bought: 'Bought', wrapped: 'Wrapped' };\nconst LAST_KEY = 'familySanta:last';\n\nconst state = {\n  session: nu",
    "ll, // { me, family, members }\n  route: { name: 'boot', params: {} },\n  data: null,\n  dataKey: '',\n  editing: null,\n  adding: false,\n  hideTaken: false,\n  stamped: null,\n  join: { mode: 'pick', member",
    "Id: null },\n};\n\n// ---------- small utils ----------\n\nconst plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;\nconst randomColor = () => Object.keys(COLORS)[Math.floor(Math.random() * Object.k",
    "eys(COLORS).length)];\n\nfunction remember(family) {\n  try { localStorage.setItem(LAST_KEY, JSON.stringify({ code: family.code, name: family.name })); } catch { /* private mode */ }\n}\nfunction recall() ",
    "{\n  try { return JSON.parse(localStorage.getItem(LAST_KEY) || 'null'); } catch { return null; }\n}\n\nfunction goto(hash) {\n  if (location.hash === hash || (hash === '#/' && !location.hash)) navigate();\n",
    "  else location.hash = hash;\n}\n\nfunction memberMap(members) {\n  return Object.fromEntries((members || state.session?.members || []).map((m) => [m.id, m]));\n}\n\nfunction namesOf(ids, { exclude } = {}) {",
    "\n  const map = memberMap(state.data?.members);\n  const fallback = memberMap();\n  const names = ids.filter((id) => id !== exclude).map((id) => (map[id] || fallback[id])?.name || 'someone');\n  if (names",
    ".length <= 2) return names.join(' & ');\n  return `${names.slice(0, -1).join(', ')} & ${names.at(-1)}`;\n}\n\n// ---------- shared pieces ----------\n\nfunction colorPicker(selected = randomColor()) {\n  ret",
    'urn html`<div class="swatches" role="radiogroup" aria-label="Ornament color">\n    ${Object.entries(COLORS).map(([key, hex]) => html`<label class="swatch" style="--c:${hex}">\n      <input type="radio" ',
    'name="color" value="${key}" ${key === selected ? raw(\'checked\') : \'\'}>\n      <span class="swatch-ball"></span><span class="sr">${key}</span>\n    </label>`)}\n  </div>`;\n}\n\nfunction pinField(label = \'Ma',
    "ke a PIN', hint = '4 to 8 numbers. Keeps nosy relatives out of your account.', autocomplete = 'new-password') {\n  return html`<label class=\"field\"><span>${label} ${hint ? html`<small>${hint}</small>` ",
    ': \'\'}</span>\n    <input class="pin-input" name="pin" type="password" inputmode="numeric" pattern="[0-9]*" minlength="4" maxlength="8" autocomplete="${autocomplete}" required>\n  </label>`;\n}\n\nconst tag',
    'String = raw(`<svg class="tag-string" viewBox="0 0 34 42" aria-hidden="true"><path d="M4 39 C 1 27, 17 25, 15 15 S 25 3, 33 1" fill="none" stroke="#c63a2e" stroke-width="3" stroke-linecap="round"/></s',
    "vg>`);\n\nfunction tagShell(inner, { cls = '', id = 'x', outside = '', tagName = 'article', attrs = '' } = {}) {\n  return html`${raw(`<${tagName}`)} class=\"tag ${cls}\" style=\"--tilt:${tilt(id).toFixed(2",
    ')}deg" ${raw(attrs)}>\n    <div class="tag-shape"><div class="tag-inner">\n      <span class="tag-hole" aria-hidden="true"></span>\n      ${inner}\n    </div></div>\n    ${tagString}\n    ${outside}\n  ${raw',
    '(`</${tagName}>`)}`;\n}\n\nfunction wantBadge(w) {\n  return html`<span class="want want-${w}" title="${WANT[w]}">${[1, 2, 3].map((i) => (i <= w ? icons.starFill : icons.star))}<span>${WANT[w]}</span></sp',
    'an>`;\n}\n\nfunction stepper(claim) {\n  return html`<div class="stepper" role="group" aria-label="Gift status">\n    ${Object.keys(STEP).map((s) => html`<button type="button" class="step ${s === claim.sta',
    'tus ? \'on\' : \'\'}" data-action="status" data-id="${claim.id}" data-status="${s}" aria-pressed="${s === claim.status}">${STEP[s]}</button>`)}\n  </div>`;\n}\n\nfunction stamp(claim) {\n  const label = claim.',
    "status === 'dibs' ? (claim.mine ? 'My dibs!' : 'Dibs!') : STEP[claim.status];\n  const cls = [claim.mine ? 'is-mine' : '', claim.status === 'wrapped' ? 'is-wrapped' : ''].join(' ');\n  return html`<span",
    ' class="stamp ${cls}" aria-hidden="true">${label}</span>`;\n}\n\nfunction cane(pct) {\n  return html`<div class="cane" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-',
    `label="Wrapped"><span style="width:\${pct}%"></span></div>\`;
}

function ticket(n) {
  let big = n;
  let label = 'sleeps till Christmas';
  if (n === 0) { big = 'Today!'; label = 'Merry Christmas'; }
`,
    '  else if (n === 1) label = \'more sleep. It\u2019s Christmas Eve!\';\n  return html`<div class="ticket-wrap"><div class="ticket">\n    <span class="ticket-num">${big}</span>\n    <span class="ticket-label">${l',
    'abel}</span>\n    <span class="ticket-stub">ADMIT ONE \xB7 DEC 25</span>\n  </div></div>`;\n}\n\nfunction sleighArt() {\n  return raw(`<svg viewBox="0 0 124 84" aria-hidden="true">\n    <rect x="30" y="10" widt',
    'h="26" height="24" rx="2" fill="#1e5640" stroke="#2b1d16" stroke-width="3"/>\n    <path d="M43 10v24M30 21h26" stroke="#e0a12f" stroke-width="3.5"/>\n    <path d="M43 10c-5-8-12-6-9-1M43 10c5-8 12-6 9-1',
    '" fill="none" stroke="#e0a12f" stroke-width="3" stroke-linecap="round"/>\n    <rect x="56" y="18" width="22" height="16" rx="2" fill="#e0a12f" stroke="#2b1d16" stroke-width="3"/>\n    <path d="M67 18v16',
    '" stroke="#c63a2e" stroke-width="3.5"/>\n    <path d="M12 34 H 94 C 104 34, 108 27, 104 18 L 112 17 C 120 34, 110 54, 92 54 H 30 C 18 54, 12 46, 12 34 Z" fill="#c63a2e" stroke="#2b1d16" stroke-width="3',
    '" stroke-linejoin="round"/>\n    <path d="M22 42 H 86" stroke="#fff5e3" stroke-width="3" stroke-linecap="round" stroke-dasharray="1 7"/>\n    <path d="M32 54 V68 M82 54 V68" stroke="#2b1d16" stroke-widt',
    'h="3.5"/>\n    <path d="M6 68 H 98 C 110 68, 116 61, 114 53" fill="none" stroke="#2b1d16" stroke-width="4" stroke-linecap="round"/>\n  </svg>`);\n}\n\n// ---------- shell ----------\n\nfunction shell(content',
    ", active) {\n  const { family } = state.session;\n  const nav = [\n    ['workshop', '#/', 'Workshop', icons.tree],\n    ['mine', '#/me', 'My list', icons.list],\n    ['sleigh', '#/sleigh', 'My sleigh', ico",
    `ns.sleigh],
    ['family', '#/family', 'Family', icons.people],
  ];
  return html\`<div class="shell">
    \${lights(48)}
    <header class="topbar">
      <a class="brand" href="#/">Family Santa</a>
 `,
    '     <span class="fam-name" title="${family.name}">${family.name}</span>\n      <nav class="nav" aria-label="Main">\n        ${nav.map(([key, href, label, ico]) => html`<a class="nav-link ${active === k',
    `ey ? 'is-on' : ''}" href="\${href}" \${active === key ? raw('aria-current="page"') : ''}>\${ico}<span>\${label}</span></a>\`)}
      </nav>
    </header>
    <main class="page" id="main">\${content}</main>
`,
    '    <footer class="foot">Family Santa \xB7 made with too much cocoa</footer>\n  </div>`;\n}\n\n// ============================================================\n// Views\n// ====================================',
    '========================\n\nfunction renderLanding() {\n  const last = recall();\n  const flakes = Array.from({ length: 46 }, (_, i) => {\n    const s = 2 + ((i * 7) % 5);\n    return html`<i class="flake" ',
    'style="left:${(i * 37) % 100}%;--s:${s}px;--t:${9 + ((i * 13) % 9)}s;--d:-${(i * 1.7) % 14}s;--sway:${(i % 2 ? 1 : -1) * (10 + (i % 5) * 6)}px;opacity:${0.35 + (s / 10)}"></i>`;\n  });\n  const demo = [',
    '\n    tagShell(html`<p class="kicker">To: Dad</p><h3 class="tag-title">Pizza stone</h3><div class="tag-meta">${wantBadge(3)}<span class="chip chip-price">~$45</span></div><p class="claim-who">Called by',
    ` <b>Aunt Kim</b></p>\`,
      { id: 'demo-a', cls: 'is-taken', outside: stamp({ status: 'dibs', mine: false }) }),
    tagShell(html\`<p class="kicker">To: Grandma</p><h3 class="tag-title">Bird puzzle</`,
    `h3><div class="tag-meta">\${wantBadge(2)}<span class="chip chip-price">~$22</span></div><p class="claim-who"><b>You</b> + <b>Ray</b> split it</p>\`,
      { id: 'demo-b', cls: 'is-taken is-mine', outsid`,
    'e: stamp({ status: \'bought\', mine: true }) }),\n    tagShell(html`<p class="kicker">To: You</p><h3 class="tag-title">Fuzzy slippers, size 9</h3><div class="tag-meta">${wantBadge(3)}</div><p class="tag-',
    `notes">Is anyone getting these? No clue!</p>\`,
      { id: 'demo-c', cls: 'is-own', outside: waxSeal() }),
  ];
  return html\`<div class="landing">
    <section class="night">
      \${lights(50)}
    `,
    '  <div class="snow" aria-hidden="true">${flakes}</div>\n      <header class="hero">\n        <div class="hero-copy">\n          <p class="kicker">For families who keep buying the same air fryer</p>\n     ',
    '     <h1 class="logo-xl" aria-label="Family Santa">${santaHat()}<span class="logo-word">Family</span><span class="logo-word">Santa</span></h1>\n          <p class="tagline">The wish list that keeps a s',
    'ecret.</p>\n          <p class="lede">Everyone posts their Christmas list. Everyone else quietly calls dibs on what they\u2019re buying. You can see what\u2019s taken on every list, <em>except your own</em>.</p>',
    '\n          <div class="cta-row">\n            <a class="btn btn-red btn-lg" href="#/start">Start our family</a>\n            <a class="btn btn-lg" href="#/join">I have a family code</a>\n          </div>',
    '\n          ${last ? html`<a class="welcome-back" href="#/join/${encodeURIComponent(last.code)}">Welcome back! Hop into ${last.name} \u2192</a>` : \'\'}\n        </div>\n        <div class="hero-art" aria-hidde',
    'n="true">${demo}</div>\n      </header>\n    </section>\n\n    <section class="how">\n      <div class="how-head">\n        <h2 class="section-title">Here\u2019s the trick</h2>\n        <p class="sub" style="marg',
    'in-inline:auto">Three rules. No spreadsheets, no group-chat detective work.</p>\n      </div>\n      <div class="how-grid">\n        <article class="how-step"><span class="how-num">1</span><h3>Write your',
    ' list</h3><p>Add what you\u2019re hoping for, with links, sizes, and the exact shade of green. Be picky. It helps.</p></article>\n        <article class="how-step"><span class="how-num">2</span><h3>Call dib',
    's</h3><p>Find something on someone\u2019s list and stamp it. Everyone else sees it\u2019s taken, so nobody doubles up.</p></article>\n        <article class="how-step"><span class="how-num">3</span><h3>Stay surp',
    'rised</h3><p>Your own list never shows what\u2019s been claimed. No hints and no peeking. Santa\u2019s rules.</p></article>\n      </div>\n      <div class="how-rogue">${icons.gift}<p><b>Going off-list?</b> Log a',
    ' surprise gift for anyone and the rest of the family will see you\u2019ve got it covered. They won\u2019t.</p></div>\n    </section>\n    <footer class="foot">Family Santa \xB7 made with too much cocoa \xB7 no elves we',
    're harmed</footer>\n  </div>`;\n}\n\nfunction authLayout(content, back = \'#/\') {\n  return html`<div class="auth-page">\n    ${lights(40)}\n    <div class="auth-wrap">\n      <a class="mini-brand" href="#/">F',
    'amily Santa</a><br>\n      <a class="back" href="${back}">${icons.back} Back</a>\n      ${content}\n    </div>\n  </div>`;\n}\n\nfunction renderStart() {\n  return authLayout(html`<div class="paper-card">\n   ',
    ' <h1 class="title">Open a family workshop</h1>\n    <p class="sub">You\u2019ll get a family code to drop in the group chat. Takes about a minute.</p>\n    <form data-form="create" autocomplete="off">\n      <',
    'label class="field"><span>Family name</span><input name="familyName" required maxlength="60" placeholder="The Jenkins Crew"></label>\n      <label class="field"><span>Your name</span><input name="name"',
    ' required maxlength="40" placeholder="What the family calls you" autocomplete="given-name"></label>\n      <fieldset class="field"><legend>Pick your ornament</legend>${colorPicker()}</fieldset>\n      $',
    '{pinField()}\n      <button class="btn btn-red btn-lg" type="submit">Open the workshop</button>\n    </form>\n  </div>`);\n}\n\nfunction renderJoinCode() {\n  return authLayout(html`<div class="paper-card">\n',
    '    <h1 class="title">Got a code?</h1>\n    <p class="sub">Whoever set up your family has a code that looks like <b>JINGLE-7K3M9Q</b>. Older codes still work.</p>\n    <form data-form="join-code" autoco',
    'mplete="off">\n      <label class="field"><span>Family code</span><input name="code" required maxlength="24" placeholder="JINGLE-7K3M9Q" autocapitalize="characters" spellcheck="false" style="font-famil',
    'y:var(--mono);font-weight:700;letter-spacing:.08em;text-transform:uppercase"></label>\n      <button class="btn btn-red btn-lg" type="submit">Find my family</button>\n    </form>\n  </div>`);\n}\n\nfunction',
    ' renderJoin(d) {\n  if (d.error) {\n    return authLayout(html`<div class="paper-card center">\n      <h1 class="title">Hmm, no luck</h1>\n      <p class="sub" style="margin-inline:auto">${d.error}</p>\n  ',
    `    <div class="btn-row" style="justify-content:center"><a class="btn btn-red" href="#/join">Try another code</a></div>
    </div>\`, '#/join');
  }
  const { family, members } = d;
  const j = state.j`,
    "oin;\n  const picked = members.find((m) => m.id === j.memberId);\n\n  if (j.mode === 'pin' && picked) {\n    if (picked.needsPin) {\n      return authLayout(html`<div class=\"paper-card has-orn\">\n        ${",
    `ornament(picked, { size: 'xl' })}
        <h1 class="title">Hi, \${picked.name}!</h1>
        <p class="sub" style="margin-inline:auto">An organizer needs to set a PIN for you. Then sign in with the PI`,
    'N they give you.</p>\n        <div class="form-actions" style="justify-content:center"><button class="btn btn-ghost" type="button" data-action="join-back">Not ${picked.name}?</button></div>\n      </div',
    '>`, `#/join/${encodeURIComponent(family.code)}`);\n    }\n    return authLayout(html`<div class="paper-card has-orn">\n      ${ornament(picked, { size: \'xl\' })}\n      <h1 class="title">Hi, ${picked.name}',
    `!</h1>
      <p class="sub" style="margin-inline:auto">Pop in your PIN.</p>
      <form data-form="login" style="margin-top:18px">
        \${pinField('Your PIN', '', 'current-password')}
        <div `,
    'class="form-actions"><button class="btn btn-red btn-lg" type="submit">Come on in</button><button class="btn btn-ghost" type="button" data-action="join-back">Not ${picked.name}?</button></div>\n      </',
    'form>\n    </div>`, `#/join/${encodeURIComponent(family.code)}`);\n  }\n\n  if (j.mode === \'new\' || !members.length) {\n    return authLayout(html`<div class="paper-card">\n      <p class="kicker">Joining $',
    '{family.name}</p>\n      <h1 class="title">Pull up a chair</h1>\n      <p class="sub">Tell the family who you are.</p>\n      <form data-form="join" autocomplete="off">\n        <label class="field"><span',
    '>Your name</span><input name="name" required maxlength="40" placeholder="What the family calls you" autocomplete="given-name"></label>\n        <fieldset class="field"><legend>Pick your ornament</legen',
    'd>${colorPicker()}</fieldset>\n        ${pinField()}\n        <div class="form-actions">\n          <button class="btn btn-red btn-lg" type="submit">Join the family</button>\n          ${members.length ? ',
    'html`<button class="btn btn-ghost" type="button" data-action="join-back">I\u2019m already in</button>` : \'\'}\n        </div>\n      </form>\n    </div>`);\n  }\n\n  return authLayout(html`<div class="paper-card"',
    '>\n    <p class="kicker">You\u2019re invited to</p>\n    <h1 class="title">${family.name}</h1>\n    <p class="sub">Who\u2019s this?</p>\n    <div class="who">\n      ${members.map((m) => html`<button class="who-btn"',
    ' type="button" data-action="pick-member" data-id="${m.id}">${ornament(m, { size: \'md\' })}<span>${m.name}</span></button>`)}\n    </div>\n    <div class="divider">or</div>\n    <button class="btn btn-red ',
    'btn-lg" type="button" data-action="join-new">I\u2019m new here</button>\n  </div>`);\n}\n\n// ----- Workshop -----\n\nfunction hanger(m, i, me) {\n  const isMe = m.id === me.id;\n  const drop = [22, 54, 34, 62, 26',
    ", 46, 38][i % 7];\n  let meta;\n  let metaCls = '';\n  if (isMe) meta = `You \xB7 ${plural(m.wishCount, 'wish', 'wishes')}`;\n  else if (!m.wishCount) meta = 'No wishes yet';\n  else if (m.openCount === 0) { ",
    "meta = 'All taken care of'; metaCls = 'is-done'; }\n  else { meta = `${m.openCount} of ${m.wishCount} up for grabs`; metaCls = 'is-open'; }\n  return html`<li class=\"hanger\" style=\"--drop:${drop}px\">\n  ",
    '  <a class="hang-link" href="${isMe ? \'#/me\' : `#/m/${m.id}`}" aria-label="${isMe ? \'Your list\' : `${possessive(m.name)} list`}">\n      <span class="hang-string"></span>\n      ${ornament(m, { size: \'l',
    'g\', you: isMe })}\n      <span class="hang-name">${m.name}</span>\n      <span class="hang-meta ${metaCls}">${meta}</span>\n      ${m.managed ? html`<span class="hang-flag">doesn\u2019t log in</span>` : \'\'}\n ',
    "   </a>\n  </li>`;\n}\n\nfunction gossipLine(a, me, byId) {\n  const who = (id) => (id === me.id ? 'You' : byId[id]?.name || 'Someone');\n  const whom = (id) => (id === me.id ? 'you' : byId[id]?.name || 'so",
    "meone');\n  const actor = html`<b>${who(a.actorId)}</b>`;\n  const t = html`<q>${a.title}</q>`;\n  const to = html`<b>${whom(a.recipientId)}</b>`;\n  const lines = {\n    started: () => html`${actor} opene",
    "d the workshop`,\n    joined: () => html`${actor} joined the family`,\n    added: () => html`${actor} added <b>${a.title}</b> to the family`,\n    wish: () => (a.recipientId === a.actorId ? html`${actor}",
    " wished for ${t}` : html`${actor} added ${t} to ${possessive(whom(a.recipientId))} list`),\n    dibs: () => html`${actor} called dibs on ${t} for ${to}`,\n    chipin: () => html`${actor} chipped in on $",
    "{t} for ${to}`,\n    surprise: () => html`${actor} planned a surprise for ${to}: ${t}`,\n    bought: () => html`${actor} bought ${t} for ${to}`,\n    wrapped: () => html`${actor} wrapped ${t} for ${to}`,",
    '\n  };\n  if (!lines[a.type]) return \'\';\n  return html`<li class="gossip-line gossip-${a.type}"><span class="dot"></span><span>${lines[a.type]()}</span><time>${timeAgo(a.at)}</time></li>`;\n}\n\nfunction r',
    "enderWorkshop(d) {\n  const { me, family } = d;\n  const byId = memberMap(d.members);\n  const meFull = byId[me.id];\n  const others = d.members.filter((m) => m.id !== me.id).sort((a, b) => a.name.localeC",
    "ompare(b.name));\n  const share = d.sleigh.reduce((sum, g) => sum + (g.price || 0) / g.giverIds.length, 0);\n  const wrapped = d.sleigh.filter((g) => g.status === 'wrapped').length;\n  const pct = d.slei",
    'gh.length ? Math.round((wrapped / d.sleigh.length) * 100) : 0;\n\n  return shell(html`\n    <section class="hello">\n      <div>\n        <p class="hand hello-hi">Hey ${me.name}!</p>\n        <h1 class="pag',
    'e-title">The Workshop</h1>\n        <p class="sub">Tap an ornament to see someone\u2019s list and call dibs.</p>\n      </div>\n      ${ticket(sleepsUntilChristmas())}\n    </section>\n\n    <section class="garl',
    'and" aria-label="Your family">\n      <ul class="hangers">${[meFull, ...others].map((m, i) => hanger(m, i, me))}</ul>\n    </section>\n\n    ${!others.length ? html`<div class="invite-nudge">\n      <p>It\u2019',
    's lonely up here! Send the family your code <b>${family.code}</b> so they can join.</p>\n      <button class="btn btn-red" data-action="copy-link">${icons.copy} Copy invite link</button>\n    </div>` : ',
    '\'\'}\n\n    <div class="duo">\n      <section class="panel panel-sleigh">\n        <h2 class="panel-title">${icons.sleigh} Your sleigh</h2>\n        ${d.sleigh.length ? html`\n          <div class="sleigh-st',
    "ats\">\n            <div><b>${d.sleigh.length}</b><span>${d.sleigh.length === 1 ? 'gift' : 'gifts'}</span></div>\n            <div><b>${money(Math.round(share))}</b><span>your share</span></div>\n        ",
    '    <div><b>${wrapped}/${d.sleigh.length}</b><span>wrapped</span></div>\n          </div>\n          ${cane(pct)}\n          <a class="btn btn-pine" href="#/sleigh">Open my sleigh</a>`\n        : html`<p ',
    'class="empty-note">Empty so far. Pick someone up top and call dibs on something!</p>`}\n      </section>\n      <section class="panel panel-gossip">\n        <h2 class="panel-title">${icons.gift} Worksho',
    'p gossip</h2>\n        <p class="panel-sub">Anything about gifts for you is scrubbed from here.</p>\n        ${d.activity.length ? html`<ul class="gossip">${d.activity.map((a) => gossipLine(a, me, byId)',
    ")}</ul>` : html`<p class=\"empty-note\">Quiet in here. Too quiet.</p>`}\n      </section>\n    </div>\n  `, 'workshop');\n}\n\n// ----- A list (yours or someone else's) -----\n\nfunction wishForm(owner, item, s",
    "hielded) {\n  const editing = !!item;\n  const who = shielded ? 'you' : 'they';\n  return tagShell(html`\n    <p class=\"tag-form-title hand\">${editing ? 'Fix up this wish' : shielded ? 'New wish' : `New w",
    'ish for ${owner.name}`}</p>\n    <label class="field"><span>What is it?</span><input name="title" required maxlength="120" value="${item?.title || \'\'}" placeholder="Wool socks, the scratchy-free kind">',
    `</label>
    <label class="field"><span>Link <small>(optional)</small></span><input name="url" inputmode="url" maxlength="2000" value="\${item?.url || ''}" placeholder="Paste a link to the exact thing"`,
    `></label>
    <label class="field"><span>Roughly how much? <small>(optional)</small></span><input name="price" inputmode="decimal" maxlength="12" value="\${item?.price ?? ''}" placeholder="$"></label>
`,
    '    <fieldset class="field want-pick"><legend>How much do ${who} want it?</legend>\n      ${[1, 2, 3].map((w) => html`<label class="pill"><input type="radio" name="want" value="${w}" ${(item?.want ?? 2',
    `) === w ? raw('checked') : ''}><span>\${WANT[w]}</span></label>\`)}
    </fieldset>
    <label class="field"><span>Notes <small>(size, color, \u201CNOT the blue one\u201D)</small></span><textarea name="notes" row`,
    `s="2" maxlength="500">\${item?.notes || ''}</textarea></label>
    <div class="form-actions">
      <button class="btn btn-red" type="submit">\${editing ? 'Save changes' : 'Add to the list'}</button>
  `,
    `    <button class="btn btn-ghost" type="button" data-action="\${editing ? 'cancel-edit' : 'close-add'}">Cancel</button>
    </div>\`,
  { id: item?.id || 'new', cls: 'tag-form', tagName: 'form', attrs: `,
    '`data-form="${editing ? \'edit-wish\' : \'add-wish\'}" data-id="${editing ? item.id : owner.id}" autocomplete="off"` });\n}\n\nfunction wishTag(it, d) {\n  if (state.editing === it.id) return wishForm(d.membe',
    "r, it, d.shielded);\n  const c = it.claim;\n  const meId = state.session.me.id;\n  const cls = ['tag', c ? 'is-taken' : '', c?.mine ? 'is-mine' : '', d.shielded ? 'is-own' : '', state.stamped === it.id ?",
    ` 'just-stamped' : ''].join(' ');

  let foot;
  if (d.shielded) {
    foot = html\`<button class="btn btn-sm" data-action="edit-wish" data-id="\${it.id}">\${icons.pencil} Edit</button>
      <button clas`,
    's="icon-btn" data-action="delete-wish" data-id="${it.id}" title="Remove this wish" aria-label="Remove ${it.title}">${icons.trash}</button>`;\n  } else if (!c) {\n    foot = html`<button class="btn btn-r',
    'ed" data-action="dibs" data-id="${it.id}">Call dibs</button>`;\n  } else if (c.mine) {\n    const partners = c.giverIds.length > 1 ? html` with <b>${namesOf(c.giverIds, { exclude: meId })}</b>` : \'\';\n  ',
    '  foot = html`<div style="display:grid;gap:8px;width:100%">\n      <span class="claim-who">It\u2019s yours${partners}.</span>\n      <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center">${step',
    'per(c)}<button class="btn btn-ghost btn-sm" data-action="undibs" data-id="${c.id}">Un-dibs</button></div>\n    </div>`;\n  } else {\n    foot = html`<span class="claim-who"><b>${namesOf(c.giverIds)}</b> ',
    `\${c.giverIds.length > 1 ? 'are' : 'is'} on it \xB7 \${STATUS[c.status].toLowerCase()}</span>
      <span class="spacer"></span>
      <button class="btn btn-sm" data-action="chip-in" data-id="\${c.id}" tit`,
    'le="Split the cost with them">Chip in</button>`;\n  }\n\n  const managedTools = !d.shielded && d.canEdit\n    ? html`<div style="display:flex;gap:2px;margin-left:auto"><button class="icon-btn" data-action',
    '="edit-wish" data-id="${it.id}" aria-label="Edit">${icons.pencil}</button><button class="icon-btn" data-action="delete-wish" data-id="${it.id}" aria-label="Remove">${icons.trash}</button></div>`\n    :',
    ' \'\';\n\n  return tagShell(html`\n    <h3 class="tag-title">${it.title}</h3>\n    <div class="tag-meta">${wantBadge(it.want)}${it.price != null ? html`<span class="chip chip-price">~${money(it.price)}</spa',
    'n>` : \'\'}</div>\n    ${it.notes ? html`<p class="tag-notes">${it.notes}</p>` : \'\'}\n    ${it.url ? html`<a class="tag-link" href="${it.url}" target="_blank" rel="noopener noreferrer">${icons.link} ${hos',
    "t(it.url)}</a>` : ''}\n    ${c?.mine && c.wishChangedSinceDibs ? html`<p class=\"heads-up\">${icons.heads}<span>${d.member.name} changed this wish after you called dibs. Double-check it.</span><button da",
    'ta-action="ack" data-id="${c.id}">Got it</button></p>` : \'\'}\n    <footer class="tag-foot">${foot}${managedTools}</footer>`,\n  { id: it.id, cls: cls.replace(/^tag /, \'\'), outside: html`${c ? stamp(c) :',
    " ''}${d.shielded ? waxSeal() : ''}`, attrs: `data-item=\"${it.id}\"` });\n}\n\nfunction surpriseRow(s) {\n  const meId = state.session.me.id;\n  const by = s.mine\n    ? (s.giverIds.length > 1 ? `You + ${name",
    `sOf(s.giverIds, { exclude: meId })}\` : 'You')
    : namesOf(s.giverIds);
  return html\`<li class="surprise \${s.mine ? 'is-mine' : ''}">
    <span class="surprise-bow" aria-hidden="true">\${icons.gift}<`,
    '/span>\n    <div class="surprise-main">\n      <span><b>${s.title}</b> ${s.price != null ? html`<span class="chip">~${money(s.price)}</span>` : \'\'}</span>\n      <span class="surprise-by">${by} \xB7 ${STATU',
    "S[s.status].toLowerCase()}${s.orphanedFrom ? ' \xB7 was on their list, then removed' : ''}</span>\n    </div>\n    <div class=\"surprise-actions\">\n      ${s.mine\n        ? html`${stepper(s)}<button class=\"i",
    'con-btn" data-action="undibs" data-id="${s.id}" aria-label="Remove">${icons.trash}</button>`\n        : html`<button class="btn btn-sm" data-action="chip-in" data-id="${s.id}">Chip in</button>`}\n    </',
    "div>\n  </li>`;\n}\n\nfunction renderMember(d) {\n  const { member: m, shielded, canEdit, items, surprises } = d;\n  const open = items.filter((i) => !i.claim).length;\n  const taken = items.length - open;\n ",
    " const shown = !shielded && state.hideTaken ? items.filter((i) => !i.claim) : items;\n  const showForm = canEdit && (state.adding || items.length === 0);\n\n  let subline;\n  if (shielded) subline = `${pl",
    "ural(items.length, 'wish', 'wishes')} \xB7 spoiler shield on`;\n  else subline = `${open} up for grabs \xB7 ${taken} taken${surprises.length ? ` \xB7 ${plural(surprises.length, 'surprise', 'surprises')} planned",
    "` : ''}`;\n\n  const addTile = canEdit\n    ? (showForm ? wishForm(m, null, shielded) : html`<button class=\"add-wish-btn\" data-action=\"open-add\">${icons.plus} Add a wish</button>`)\n    : '';\n\n  const emp",
    "ty = !items.length && !canEdit\n    ? html`<p class=\"empty-note\">${m.name} hasn\u2019t added any wishes yet. Maybe give them a nudge? Or plan an off-list surprise below.</p>`\n    : '';\n\n  return shell(html`",
    '\n    <a class="back" href="#/">${icons.back} Workshop</a>\n    <section class="list-head">\n      ${ornament(m, { size: \'xl\', you: shielded })}\n      <div>\n        <p class="kicker">${shielded ? \'Your C',
    "hristmas list' : 'Christmas list'}</p>\n        <h1 class=\"page-title\">${shielded ? 'My wishes' : `${possessive(m.name)} wishes`}</h1>\n        <p class=\"sub\">${subline}</p>\n      </div>\n    </section>\n",
    '\n    ${shielded ? html`<div class="shield">${shieldArt()}<p><b>Spoiler shield is on</b>Your family sees this list, but you\u2019ll never see who\u2019s getting what. Add, edit and delete all you like, and you w',
    "on\u2019t spoil anyone\u2019s plans.</p></div>` : ''}\n    ${m.managed ? html`<p class=\"managed-note\"><b>${m.name} doesn\u2019t log in</b>, so anyone in the family can add to or edit this list, and everyone can see w",
    'hat\u2019s been claimed.</p>` : \'\'}\n\n    ${!shielded && taken ? html`<div class="list-tools"><span></span><label class="toggle"><input type="checkbox" data-change="toggle-taken" ${state.hideTaken ? raw(\'ch',
    "ecked') : ''}> Hide the taken ones (${taken})</label></div>` : ''}\n\n    ${empty}\n    ${shown.length || addTile ? html`<div class=\"tags\">${shown.map((it) => wishTag(it, d))}${addTile}</div>` : ''}\n\n   ",
    ' ${!shielded ? html`<section class="surprises">\n      <div class="surprises-head">\n        <h2 class="section-title">Off-list surprises</h2>\n        <p class="sub">Getting ${m.name} something that isn',
    "\u2019t on the list? Jot it here so nobody else buys the same thing.${m.managed ? '' : ` ${m.name} will never see this.`}</p>\n      </div>\n      ${surprises.length ? html`<ul class=\"surprise-list\">${surpri",
    'ses.map(surpriseRow)}</ul>` : \'\'}\n      <form class="surprise-form" data-form="surprise" data-id="${m.id}" autocomplete="off">\n        <input name="title" required maxlength="120" placeholder="I\u2019m get',
    'ting ${m.name}\u2026" aria-label="What you\'re getting ${m.name}">\n        <input name="price" inputmode="decimal" maxlength="12" placeholder="$ (optional)" aria-label="Rough price">\n        <button class="',
    "btn btn-pine\" type=\"submit\">${icons.plus} Log it</button>\n      </form>\n    </section>` : ''}\n  `, shielded ? 'mine' : 'workshop');\n}\n\n// ----- Sleigh -----\n\nfunction renderSleigh(d) {\n  const meId = ",
    "state.session.me.id;\n  const byId = memberMap(d.members);\n  const groups = new Map();\n  for (const g of d.gifts) {\n    if (!groups.has(g.recipientId)) groups.set(g.recipientId, []);\n    groups.get(g.r",
    "ecipientId).push(g);\n  }\n  const ordered = [...groups.entries()].sort(([a], [b]) => (byId[a]?.name || '').localeCompare(byId[b]?.name || ''));\n  const share = d.gifts.reduce((sum, g) => sum + (g.price",
    " || 0) / g.giverIds.length, 0);\n  const wrapped = d.gifts.filter((g) => g.status === 'wrapped').length;\n  const bought = d.gifts.filter((g) => g.status !== 'dibs').length;\n  const pct = d.gifts.length",
    " ? Math.round((wrapped / d.gifts.length) * 100) : 0;\n\n  const row = (g, r) => {\n    const split = g.giverIds.length > 1 ? ` \xB7 split with ${namesOf(g.giverIds, { exclude: meId })}` : '';\n    const pric",
    "e = g.price != null ? ` \xB7 ~${money(g.price)}${g.giverIds.length > 1 ? ` (your share ${money(Math.round(g.price / g.giverIds.length))})` : ''}` : '';\n    return html`<li class=\"sleigh-row status-${g.st",
    `atus}">
      <div class="sleigh-row-main">
        <b class="sleigh-row-title">\${g.title}</b>
        <span class="sleigh-row-meta">\${g.kind === 'item' ? 'From their list' : 'Off-list surprise'}\${spl`,
    'it}${price}</span>\n        ${g.url ? html`<a class="tag-link" href="${g.url}" target="_blank" rel="noopener noreferrer">${icons.link} ${host(g.url)}</a>` : \'\'}\n        ${g.orphanedFrom ? html`<p class',
    "=\"heads-up\">${icons.heads}<span>${r?.name || 'They'} took this off their list. Still getting it? It\u2019s an off-list surprise now.</span></p>` : ''}\n        ${g.wishChangedSinceDibs ? html`<p class=\"head",
    's-up">${icons.heads}<span>${r?.name || \'They\'} changed this wish after you called dibs. Double-check the details.</span><button data-action="ack" data-id="${g.id}">Got it</button></p>` : \'\'}\n      </d',
    'iv>\n      <div class="sleigh-row-actions">${stepper(g)}<button class="icon-btn" data-action="undibs" data-id="${g.id}" aria-label="Drop this gift">${icons.trash}</button></div>\n    </li>`;\n  };\n\n  ret',
    'urn shell(html`\n    <section class="list-head">\n      <span class="sleigh-art">${sleighArt()}</span>\n      <div>\n        <p class="kicker">Your secret shopping list</p>\n        <h1 class="page-title">',
    'My sleigh</h1>\n        <p class="sub">Everything you\u2019ve called dibs on, in one place. Mark things bought and wrapped as you go.</p>\n      </div>\n    </section>\n\n    ${d.gifts.length ? html`\n      <div',
    ` class="stats-bar">
        <div class="stat"><b>\${d.gifts.length}</b><span>\${d.gifts.length === 1 ? 'gift' : 'gifts'}</span></div>
        <div class="stat"><b>\${money(Math.round(share))}</b><span>yo`,
    'ur share</span></div>\n        <div class="stat"><b>${bought}</b><span>bought</span></div>\n        ${cane(pct)}\n      </div>\n      ${ordered.map(([rid, gifts]) => {\n        const r = byId[rid];\n       ',
    ' return html`<section class="sleigh-group">\n          <header class="sleigh-group-head">${ornament(r, { size: \'sm\' })}<h2>For ${r?.name || \'someone\'}</h2>${r ? html`<a href="#/m/${r.id}">${possessive(',
    'r.name)} list \u2192</a>` : \'\'}</header>\n          <ul class="sleigh-rows">${gifts.map((g) => row(g, r))}</ul>\n        </section>`;\n      })}`\n    : html`<div class="panel center"><p class="empty-note">You',
    'r sleigh is empty! Head to the workshop and call dibs on something.</p><a class="btn btn-red" href="#/">Go to the workshop</a></div>`}\n  `, \'sleigh\');\n}\n\n// ----- Family -----\n\nfunction renderFamily(d',
    ") {\n  const { me, family } = d;\n  const members = [...d.members].sort((a, b) => (a.id === me.id ? -1 : b.id === me.id ? 1 : a.name.localeCompare(b.name)));\n  const meFull = d.members.find((m) => m.id ",
    `=== me.id) || me;

  const rowActions = (m) => {
    if (m.id === me.id) return '';
    const out = [];
    if (me.organizer && !m.managed) {
      out.push(html\`<button class="btn btn-ghost" data-act`,
    'ion="reset-pin" data-id="${m.id}">Reset PIN</button>`);\n      out.push(html`<button class="btn btn-ghost" data-action="toggle-org" data-id="${m.id}" data-value="${m.organizer ? \'\' : \'1\'}">${m.organize',
    `r ? 'Remove organizer' : 'Make organizer'}</button>\`);
    }
    if (me.organizer || m.managed) out.push(html\`<button class="btn btn-ghost" data-action="remove-member" data-id="\${m.id}">Remove</button`,
    ">`);\n    return out.length ? html`<span class=\"roster-actions\">${out}</span>` : '';\n  };\n\n  return shell(html`\n    <section class=\"list-head\">\n      ${ornament(meFull, { size: 'xl', you: true })}\n    ",
    `  <div>
        <p class="kicker">The family</p>
        <h1 class="page-title">\${family.name}</h1>
        <p class="sub">\${plural(d.members.length, 'person', 'people')} on the nice list.</p>
      <`,
    '/div>\n    </section>\n\n    <div class="fam-grid">\n      <section class="panel">\n        <h2 class="panel-title">${icons.share} Invite the family</h2>\n        <p class="panel-sub">Drop the code or link ',
    'in the family group chat. Anyone with it can join.</p>\n        <div class="code-ticket"><span class="code-label">Family code</span><span class="code">${family.code}</span></div>\n        <div class="bt',
    'n-row">\n          <button class="btn btn-red" data-action="copy-link">${icons.copy} Copy invite link</button>\n          ${navigator.share ? html`<button class="btn" data-action="share-link">${icons.sh',
    'are} Share</button>` : \'\'}\n        </div>\n      </section>\n\n      <section class="panel">\n        <h2 class="panel-title">${icons.people} Who\u2019s in</h2>\n        <ul class="roster-list">\n          ${mem',
    'bers.map((m) => html`<li class="roster-row">\n            ${ornament(m, { size: \'sm\' })}\n            <span class="roster-name">${m.name}</span>\n            ${m.id === me.id ? html`<span class="role rol',
    "e-pine\">you</span>` : ''}\n            ${m.organizer ? html`<span class=\"role\">organizer</span>` : ''}\n            ${m.managed ? html`<span class=\"role\">no login</span>` : ''}\n            ${m.needsPin ",
    '? html`<span class="role">needs a PIN</span>` : \'\'}\n            ${rowActions(m)}\n          </li>`)}\n        </ul>\n        <details class="add-managed">\n          <summary>Add someone who won\u2019t log in<',
    '/summary>\n          <p class="sub">Little kids, grandparents, the dog. Anyone can edit their list, and everyone can see what\u2019s claimed for them.</p>\n          <form data-form="add-managed" autocomplet',
    'e="off">\n            <label class="field"><span>Name</span><input name="name" required maxlength="40" placeholder="Grandpa Joe"></label>\n            <fieldset class="field"><legend>Ornament</legend>${',
    'colorPicker()}</fieldset>\n            <button class="btn btn-pine" type="submit">${icons.plus} Add to the family</button>\n          </form>\n        </details>\n      </section>\n\n      <section class="p',
    'anel">\n        <h2 class="panel-title">${icons.star} You</h2>\n        <form data-form="profile" autocomplete="off">\n          <label class="field"><span>Your name</span><input name="name" required max',
    'length="40" value="${me.name}"></label>\n          <fieldset class="field"><legend>Your ornament</legend>${colorPicker(me.color)}</fieldset>\n          <button class="btn btn-pine" type="submit">Save</b',
    'utton>\n        </form>\n        <details>\n          <summary>Change my PIN</summary>\n          <form data-form="pin" autocomplete="off">\n            <label class="field"><span>Current PIN</span><input ',
    'class="pin-input" name="currentPin" type="password" inputmode="numeric" pattern="[0-9]*" minlength="4" maxlength="8" required autocomplete="current-password"></label>\n            <label class="field">',
    '<span>New PIN</span><input class="pin-input" name="newPin" type="password" inputmode="numeric" pattern="[0-9]*" minlength="4" maxlength="8" required autocomplete="new-password"></label>\n            <b',
    'utton class="btn btn-pine" type="submit">${icons.lock} Update PIN</button>\n          </form>\n        </details>\n        <button class="btn" data-action="logout">${icons.door} Sign out</button>\n      <',
    '/section>\n\n      ${me.organizer ? html`<section class="panel">\n        <h2 class="panel-title">${icons.pencil} Organizer stuff</h2>\n        <p class="panel-sub">Organizers can rename the family, reset',
    ' forgotten PINs, and remove people.</p>\n        <form data-form="rename-family" autocomplete="off">\n          <label class="field"><span>Family name</span><input name="name" required maxlength="60" va',
    `lue="\${family.name}"></label>
          <button class="btn btn-pine" type="submit">Rename</button>
        </form>
      </section>\` : ''}
    </div>
  \`, 'family');
}

function renderError(err) {
  c`,
    'onst inner = html`<div class="panel center" style="max-width:520px;margin:40px auto">\n    <h1 class="title">Uh oh, tangled lights</h1>\n    <p class="sub" style="margin:10px auto 18px">${err.message}</',
    'p>\n    <div class="btn-row" style="justify-content:center"><button class="btn btn-red" data-action="retry">Try again</button><a class="btn" href="#/">Workshop</a></div>\n  </div>`;\n  return state.sessi',
    "on ? shell(inner, '') : authLayout(inner);\n}\n\n// ============================================================\n// Routing\n// ============================================================\n\nconst views = ",
    "{\n  landing: { render: renderLanding },\n  start: { render: renderStart },\n  joinCode: { render: renderJoinCode },\n  join: {\n    load: ({ code }) => get(`/families/${encodeURIComponent(code)}`).catch((",
    "e) => ({ error: e.message })),\n    render: renderJoin,\n  },\n  workshop: { auth: true, load: () => get('/overview'), render: renderWorkshop },\n  member: { auth: true, load: ({ id }) => get(`/members/${",
    "encodeURIComponent(id)}`), render: renderMember },\n  sleigh: { auth: true, load: () => get('/sleigh'), render: renderSleigh },\n  family: { auth: true, load: () => get('/overview'), render: renderFamil",
    "y },\n};\n\nfunction parseRoute(hash) {\n  const h = (hash || '').replace(/^#/, '') || '/';\n  const signedIn = !!state.session;\n  let m;\n  if (h === '/start') return { name: 'start', params: {} };\n  if (h",
    " === '/join') return { name: 'joinCode', params: {} };\n  if ((m = h.match(/^\\/join\\/([^/]+)$/))) return { name: 'join', params: { code: decodeURIComponent(m[1]).toUpperCase() } };\n  if (h === '/me' &&",
    " signedIn) return { name: 'member', params: { id: state.session.me.id } };\n  if ((m = h.match(/^\\/m\\/([^/]+)$/))) return { name: 'member', params: { id: m[1] } };\n  if (h === '/sleigh') return { name:",
    " 'sleigh', params: {} };\n  if (h === '/family') return { name: 'family', params: {} };\n  return { name: signedIn ? 'workshop' : 'landing', params: {} };\n}\n\nasync function navigate() {\n  const next = p",
    "arseRoute(location.hash);\n  const view = views[next.name];\n  if (view.auth && !state.session) {\n    location.hash = '#/';\n    return;\n  }\n  const changed = next.name !== state.route.name || JSON.strin",
    "gify(next.params) !== JSON.stringify(state.route.params);\n  if (changed) {\n    state.editing = null;\n    state.adding = false;\n    if (next.name !== 'join' || next.params.code !== state.route.params?.",
    "code) state.join = { mode: 'pick', memberId: null };\n  }\n  state.route = next;\n  await load({ scroll: changed });\n}\n\nasync function load({ scroll = false } = {}) {\n  const route = state.route;\n  const",
    " view = views[route.name];\n  try {\n    const data = view.load ? await view.load(route.params) : null;\n    if (route !== state.route) return; // user moved on\n    accept(data);\n    paint();\n    if (scr",
    "oll) window.scrollTo(0, 0);\n  } catch (err) {\n    if (err.status === 401) {\n      state.session = null;\n      location.hash = '#/';\n      if (route.name === 'workshop') navigate();\n      return;\n    }",
    "\n    app.innerHTML = String(renderError(err));\n  }\n}\n\nfunction accept(data) {\n  state.data = data;\n  state.dataKey = JSON.stringify(data);\n  if (data?.me && data.family) state.session = { me: data.me,",
    " family: data.family, members: data.members };\n  if (data?.members && state.session && state.route.name === 'sleigh') state.session.members = data.members;\n}\n\nfunction paint() {\n  const view = views[s",
    "tate.route.name];\n  app.innerHTML = String(view.render(state.data, state.route.params));\n  document.title = titleFor();\n  const focus = app.querySelector('[data-autofocus], .tag-form input[name=title]",
    ", .pin-input');\n  if (focus && (state.route.name === 'join' || state.adding || state.editing)) focus.focus({ preventScroll: state.route.name !== 'join' });\n  if (state.stamped) setTimeout(() => { stat",
    "e.stamped = null; }, 900);\n}\n\nfunction titleFor() {\n  const r = state.route.name;\n  if (r === 'member' && state.data?.member) return state.data.shielded ? 'My list \xB7 Family Santa' : `${possessive(stat",
    "e.data.member.name)} list \xB7 Family Santa`;\n  return { sleigh: 'My sleigh \xB7 Family Santa', family: 'Family \xB7 Family Santa', workshop: 'Workshop \xB7 Family Santa' }[r] || 'Family Santa';\n}\n\n// Quiet backg",
    "round refresh so dibs show up without reloading.\nfunction userIsBusy() {\n  const a = document.activeElement;\n  if (a && a.closest('#app form')) return true;\n  if (document.getElementById('dialog').ope",
    "n) return true;\n  return [...app.querySelectorAll('form input:not([type=radio]):not([type=checkbox]), form textarea')].some((el) => el.value !== el.defaultValue);\n}\nasync function poll() {\n  if (docum",
    "ent.visibilityState !== 'visible' || !state.session) return;\n  const view = views[state.route.name];\n  if (!view.auth || !view.load || userIsBusy() || state.editing) return;\n  try {\n    const route = ",
    "state.route;\n    const data = await view.load(route.params);\n    if (route !== state.route || userIsBusy()) return;\n    if (JSON.stringify(data) !== state.dataKey) {\n      accept(data);\n      paint();",
    "\n    }\n  } catch { /* try again next tick */ }\n}\n\n// ============================================================\n// Actions\n// ============================================================\n\nconst acti",
    "ons = {\n  async dibs({ id }, el) {\n    await post(`/items/${id}/dibs`);\n    state.stamped = id;\n    confetti(el);\n    toast('Dibs! It\u2019s yours. Nobody else can grab it now.');\n    await load();\n  },\n  ",
    "async 'chip-in'({ id }) {\n    await post(`/claims/${id}/chip-in`);\n    toast('You\u2019re in! Splitting it.');\n    await load();\n  },\n  async status({ id, status }, el) {\n    await patch(`/claims/${id}`, {",
    " status });\n    if (status === 'wrapped') { confetti(el); toast('Wrapped! Look at you go.'); }\n    await load();\n  },\n  async ack({ id }) {\n    await patch(`/claims/${id}`, { ack: true });\n    await l",
    "oad();\n  },\n  async undibs({ id }) {\n    const ok = await confirmDialog({ title: 'Let this one go?', message: 'It goes back up for grabs (or stays with whoever you were splitting it with).', ok: 'Un-d",
    "ibs it', danger: true });\n    if (!ok) return;\n    await del(`/claims/${id}`);\n    toast('Released back into the wild.');\n    await load();\n  },\n  'open-add'() { state.adding = true; paint(); },\n  'cl",
    "ose-add'() { state.adding = false; paint(); },\n  'edit-wish'({ id }) { state.editing = id; state.adding = false; paint(); },\n  'cancel-edit'() { state.editing = null; paint(); },\n  async 'delete-wish'",
    "({ id }) {\n    const ok = await confirmDialog({ title: 'Remove this wish?', message: 'It\u2019ll disappear from the list. If anyone already planned on it, they\u2019ll get a heads-up.', ok: 'Remove it', danger:",
    " true });\n    if (!ok) return;\n    await del(`/items/${id}`);\n    toast('Poof. Gone.');\n    await load();\n  },\n  'pick-member'({ id }) { state.join = { mode: 'pin', memberId: id }; paint(); },\n  'join",
    "-new'() { state.join = { mode: 'new', memberId: null }; paint(); },\n  'join-back'() { state.join = { mode: 'pick', memberId: null }; paint(); },\n  async 'copy-link'(_, el) {\n    const link = inviteLin",
    "k();\n    try {\n      await navigator.clipboard.writeText(link);\n      toast('Invite link copied. Paste it in the group chat!');\n    } catch {\n      await confirmDialog({ title: 'Here\u2019s your invite lin",
    "k', message: link, ok: 'Done', cancel: 'Close' });\n    }\n    confetti(el);\n  },\n  async 'share-link'() {\n    const fam = state.session.family;\n    try {\n      await navigator.share({ title: 'Family Sa",
    "nta', text: `Join ${fam.name} on Family Santa! Our code is ${fam.code}.`, url: inviteLink() });\n    } catch { /* cancelled */ }\n  },\n  async logout() {\n    await post('/logout');\n    state.session = n",
    "ull;\n    toast('Signed out. See you by the fireplace.');\n    goto('#/');\n  },\n  async 'reset-pin'({ id }) {\n    const m = memberMap(state.data.members)[id];\n    const pin = await askPin({\n      title:",
    " `Set a new PIN for ${m.name}`,\n      message: `They\u2019ll be signed out. Tell ${m.name} this PIN so they can sign in. They can change it after that.`,\n    });\n    if (!pin) return;\n    await post(`/memb",
    "ers/${id}/reset-pin`, { pin });\n    toast(`Done. Tell ${m.name} the PIN you just chose.`);\n    await load();\n  },\n  async 'toggle-org'({ id, value }) {\n    await post(`/members/${id}/organizer`, { val",
    "ue: !!value });\n    await load();\n  },\n  async 'remove-member'({ id }) {\n    const m = memberMap(state.data.members)[id];\n    const ok = await confirmDialog({ title: `Remove ${m.name}?`, message: 'The",
    "ir list and any gifts planned for them will be deleted. This can\u2019t be undone.', ok: 'Remove', danger: true });\n    if (!ok) return;\n    await del(`/members/${id}`);\n    toast(`${m.name} has left the w",
    "orkshop.`);\n    await load();\n  },\n  retry() { load(); },\n};\n\nconst changes = {\n  'toggle-taken'(el) { state.hideTaken = el.checked; paint(); },\n};\n\nconst forms = {\n  async create(v) {\n    const s = a",
    "wait post('/families', v);\n    signedIn(s, `Workshop open! Your family code is ${s.family.code}.`);\n  },\n  async 'join-code'({ code }) {\n    goto(`#/join/${encodeURIComponent(code.trim().toUpperCase()",
    ")}`);\n  },\n  async login({ pin }) {\n    const s = await post(`/families/${encodeURIComponent(state.route.params.code)}/login`, { memberId: state.join.memberId, pin });\n    signedIn(s, `Welcome back, $",
    "{s.me.name}!`);\n  },\n  async join(v) {\n    const s = await post(`/families/${encodeURIComponent(state.route.params.code)}/join`, v);\n    signedIn(s, `Welcome to the family, ${s.me.name}! Start your li",
    "st.`);\n  },\n  async 'add-wish'(v, form) {\n    await post(`/members/${form.dataset.id}/items`, v);\n    toast('Added! Keep \u2019em coming.');\n    state.adding = true;\n    await load();\n  },\n  async 'edit-wi",
    "sh'(v, form) {\n    await patch(`/items/${form.dataset.id}`, v);\n    state.editing = null;\n    toast('Saved.');\n    await load();\n  },\n  async surprise(v, form) {\n    await post(`/members/${form.datase",
    "t.id}/surprises`, v);\n    toast('Logged. Your secret\u2019s safe.');\n    await load();\n  },\n  async 'add-managed'(v) {\n    const m = await post('/members', v);\n    toast(`${m.name} is in! Anyone can fill i",
    "n their list.`);\n    await load();\n  },\n  async profile(v) {\n    await patch(`/members/${state.session.me.id}`, v);\n    toast('Looking festive.');\n    await load();\n  },\n  async pin(v, form) {\n    awa",
    "it post('/me/pin', v);\n    form.reset();\n    toast('PIN updated.');\n  },\n  async 'rename-family'(v) {\n    await patch('/family', v);\n    toast('Renamed!');\n    await load();\n  },\n};\n\nfunction signedIn",
    "(s, message) {\n  state.session = s;\n  remember(s.family);\n  toast(message);\n  goto('#/');\n}\n\nfunction inviteLink() {\n  return `${location.origin}/#/join/${encodeURIComponent(state.session.family.code)",
    "}`;\n}\n\nasync function busy(el, fn) {\n  const btn = el?.matches?.('button') ? el : el?.querySelector?.('[type=submit]');\n  if (btn) btn.disabled = true;\n  try {\n    await fn();\n  } catch (err) {\n    to",
    "ast(err.message || 'Something went sideways.', 'error');\n    if (err.status === 409) load();\n    if (err.status === 401 && state.session) { state.session = null; goto('#/'); }\n  } finally {\n    if (bt",
    "n && btn.isConnected) btn.disabled = false;\n  }\n}\n\ndocument.addEventListener('click', (e) => {\n  const el = e.target.closest('[data-action]');\n  if (!el || !actions[el.dataset.action]) return;\n  e.pre",
    "ventDefault();\n  busy(el, () => actions[el.dataset.action](el.dataset, el));\n});\n\ndocument.addEventListener('change', (e) => {\n  const el = e.target.closest('[data-change]');\n  if (el && changes[el.da",
    "taset.change]) changes[el.dataset.change](el);\n});\n\ndocument.addEventListener('submit', (e) => {\n  const form = e.target.closest('form[data-form]');\n  if (!form || !forms[form.dataset.form]) return;\n ",
    " e.preventDefault();\n  const values = Object.fromEntries(new FormData(form));\n  busy(form, () => forms[form.dataset.form](values, form));\n});\n\nwindow.addEventListener('hashchange', navigate);\ndocument",
    ".addEventListener('visibilitychange', () => document.visibilityState === 'visible' && poll());\n\n(async function boot() {\n  try {\n    const s = await get('/session');\n    state.session = s.me ? s : nul",
    "l;\n  } catch {\n    state.session = null;\n  }\n  await navigate();\n  setInterval(poll, 15000);\n})();\n"
  ].join(""),
  "/js/ui.js": [
    "// Small rendering helpers. Everything user-typed goes through `html` which\n// escapes interpolated values unless they were produced by `html`/`raw`.\n\nconst ESC = { '&': '&amp;', '<': '&lt;', '>': '&g",
    `t;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

class Raw {
  constructor(s) { this.s = s; }
  toString() { return this.s; }
}
export`,
    " const raw = (s) => new Raw(String(s));\n\nfunction renderValue(v) {\n  if (v == null || v === false || v === true) return '';\n  if (v instanceof Raw) return v.s;\n  if (Array.isArray(v)) return v.map(ren",
    "derValue).join('');\n  return esc(v);\n}\n\nexport function html(strings, ...values) {\n  let out = strings[0];\n  for (let i = 0; i < values.length; i++) out += renderValue(values[i]) + strings[i + 1];\n  r",
    "eturn new Raw(out);\n}\n\n// ---------- palette ----------\n\nexport const COLORS = {\n  cranberry: '#c63a2e',\n  pine: '#1e5640',\n  gold: '#d99a22',\n  frost: '#3f7d9c',\n  plum: '#7a3b69',\n  ember: '#d9692b'",
    ",\n  spruce: '#2a8c82',\n  berry: '#c94f7c',\n  slate: '#4b5b6b',\n  cocoa: '#7a4a2e',\n};\nexport const colorOf = (key) => COLORS[key] || COLORS.cranberry;\n\n// ---------- words ----------\n\nexport const pos",
    "sessive = (name) => (/s$/i.test(name) ? `${name}\u2019` : `${name}\u2019s`);\nexport const initial = (name) => (String(name || '?').trim()[0] || '?').toUpperCase();\n\nexport function money(n) {\n  if (n == null) r",
    "eturn '';\n  return `$${Number.isInteger(n) ? n : n.toFixed(2)}`;\n}\n\nexport function host(url) {\n  try {\n    return new URL(url).hostname.replace(/^www\\./, '');\n  } catch {\n    return 'link';\n  }\n}\n\nex",
    "port function timeAgo(ts) {\n  const s = Math.max(0, (Date.now() - ts) / 1000);\n  if (s < 60) return 'just now';\n  if (s < 3600) return `${Math.floor(s / 60)}m ago`;\n  if (s < 86400) return `${Math.flo",
    "or(s / 3600)}h ago`;\n  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d ago`;\n  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });\n}\n\nexport function sleepsUnti",
    "lChristmas(now = new Date()) {\n  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());\n  let xmas = new Date(now.getFullYear(), 11, 25);\n  if (today > xmas) xmas = new Date(now.get",
    "FullYear() + 1, 11, 25);\n  return Math.round((xmas - today) / 86400000);\n}\n\n// Stable little tilt per id so tags look hand-placed, not random on every render.\nexport function tilt(id, spread = 1.4) {\n",
    "  let h = 0;\n  for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) | 0;\n  return (((Math.abs(h) % 1000) / 1000) * 2 - 1) * spread;\n}\n\n// ---------- icons (hand-tuned, 24px grid, 2px stroke) -",
    `---------

const I = (d, extra = '') =>
  raw(\`<svg class="ico" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"`,
    ' ${extra}>${d}</svg>`);\n\nexport const icons = {\n  tree: I(\'<path d="M12 2 6 10h3l-4 6h4l-3 4h12l-3-4h4l-4-6h3z"/><path d="M12 20v2"/>\'),\n  list: I(\'<path d="M9 6h11M9 12h11M9 18h11"/><path d="m3.5 6 1',
    ` 1 2-2M3.5 12l1 1 2-2M3.5 18l1 1 2-2"/>'),
  sleigh: I('<path d="M3 7c0 6 2 9 7 9h8c2 0 3-1.5 3-3.5V9"/><path d="M2 19h17c1.7 0 3-1.3 3-3"/><path d="M8 16v3M16 16v3"/><path d="M9 7h6v5H9z"/>'),
  peop`,
    `le: I('<circle cx="9" cy="8" r="3.2"/><path d="M3 20c.6-3.6 3-5.5 6-5.5s5.4 1.9 6 5.5"/><circle cx="17.5" cy="9.5" r="2.5"/><path d="M16.5 14.6c2.4.2 4 1.9 4.5 4.6"/>'),
  link: I('<path d="M14 4h6v6"`,
    `/><path d="M20 4 11 13"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>'),
  pencil: I('<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>'),
  trash: I('<path d="M4 7h`,
    `16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 13h10l1-13"/><path d="M9 7V4h6v3"/>'),
  plus: I('<path d="M12 5v14M5 12h14"/>'),
  star: I('<path d="m12 3 2.6 5.6 6 .7-4.5 4.1 1.2 6L12 16.5 6.7 19.4`,
    `l1.2-6L3.4 9.3l6-.7z"/>'),
  starFill: I('<path d="m12 3 2.6 5.6 6 .7-4.5 4.1 1.2 6L12 16.5 6.7 19.4l1.2-6L3.4 9.3l6-.7z" fill="currentColor"/>'),
  copy: I('<rect x="8" y="8" width="12" height="12" r`,
    `x="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/>'),
  share: I('<path d="M12 3v12"/><path d="m7 8 5-5 5 5"/><path d="M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"/>'),
  back: `,
    `I('<path d="M15 5 8 12l7 7"/>'),
  gift: I('<rect x="3" y="9" width="18" height="12" rx="1"/><path d="M12 9v12M3 13h18"/><path d="M12 9c-2-4-6-5-6-2s4 2 6 2c2 0 6 1 6-2s-4-2-6 2"/>'),
  heads: I('<pat`,
    `h d="M12 3 2 20h20z"/><path d="M12 10v4M12 17v.5"/>'),
  door: I('<path d="M14 4h5v16h-5"/><path d="M10 16l4-4-4-4M14 12H4"/>'),
  lock: I('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8`,
    " 11V8a4 4 0 0 1 8 0v3\"/>'),\n};\n\n// ---------- reusable pieces ----------\n\nexport function ornament(member, { size = 'md', you = false } = {}) {\n  return html`<span class=\"orn orn-${size}${you ? ' is-y",
    'ou\' : \'\'}" style="--c:${colorOf(member?.color)}">\n    <span class="orn-cap"></span>\n    <span class="orn-ball"><span class="orn-initial">${initial(member?.name)}</span></span>\n  </span>`;\n}\n\nexport fu',
    `nction lights(count = 36) {
  const bulbs = ['#e5483b', '#f2c14e', '#3aa676', '#5aa9d6', '#f08fb0'];
  return html\`<div class="lights" aria-hidden="true">\${Array.from({ length: count }, (_, i) => html`,
    '`<span class="bulb-cell"><i class="bulb" style="--b:${bulbs[i % bulbs.length]};--d:${((i * 0.37) % 2.4).toFixed(2)}s"></i></span>`)}</div>`;\n}\n\nexport function santaHat(cls = \'hat\') {\n  return raw(`<s',
    'vg class="${cls}" viewBox="0 0 80 64" aria-hidden="true">\n    <path d="M10 46 C 14 22, 34 6, 58 12 C 66 14, 70 24, 66 34 C 62 28, 54 26, 50 32 L 56 46 Z" fill="#c63a2e" stroke="#2b1d16" stroke-width="',
    '3" stroke-linejoin="round"/>\n    <rect x="4" y="42" width="58" height="14" rx="7" fill="#fffaf0" stroke="#2b1d16" stroke-width="3"/>\n    <circle cx="67" cy="38" r="8" fill="#fffaf0" stroke="#2b1d16" s',
    'troke-width="3"/>\n  </svg>`);\n}\n\nexport function shieldArt() {\n  return raw(`<svg class="shield-art" viewBox="0 0 64 72" aria-hidden="true">\n    <defs><pattern id="cane" width="12" height="12" pattern',
    'Units="userSpaceOnUse" patternTransform="rotate(40)"><rect width="12" height="12" fill="#fffaf0"/><rect width="6" height="12" fill="#c63a2e"/></pattern></defs>\n    <path d="M32 4 L58 13 V34 C58 52 46 ',
    '63 32 68 C18 63 6 52 6 34 V13 Z" fill="url(#cane)" stroke="#2b1d16" stroke-width="3.5" stroke-linejoin="round"/>\n    <path d="M32 18 L46 23 V35 C46 45 40 51 32 54 C24 51 18 45 18 35 V23 Z" fill="#1e56',
    '40" stroke="#2b1d16" stroke-width="3" stroke-linejoin="round"/>\n    <path d="M25 36 l5 5 9-10" fill="none" stroke="#fffaf0" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>\n  </svg>`)',
    ';\n}\n\nexport function waxSeal(label = \'shh\') {\n  return html`<span class="seal" aria-label="Sealed"><span>${label}</span></span>`;\n}\n\n// ---------- toasts ----------\n\nexport function toast(message, kin',
    "d = 'ok') {\n  const box = document.getElementById('toasts');\n  const el = document.createElement('div');\n  el.className = `toast toast-${kind}`;\n  el.textContent = message;\n  box.appendChild(el);\n  re",
    "questAnimationFrame(() => el.classList.add('in'));\n  setTimeout(() => {\n    el.classList.remove('in');\n    setTimeout(() => el.remove(), 400);\n  }, kind === 'error' ? 4800 : 3000);\n}\n\n// ---------- co",
    "nfetti (paper bits + stars) ----------\n\nexport function confetti(fromEl) {\n  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;\n  const r = fromEl?.getBoundingClientRect?.() || { left",
    ": innerWidth / 2, top: innerHeight / 2, width: 0, height: 0 };\n  const x = r.left + r.width / 2;\n  const y = r.top + r.height / 2;\n  const colors = ['#c63a2e', '#1e5640', '#e0a12f', '#3f7d9c', '#fffaf",
    "0'];\n  for (let i = 0; i < 26; i++) {\n    const p = document.createElement('span');\n    p.className = `confetti ${i % 4 === 0 ? 'is-star' : ''}`;\n    p.style.left = `${x}px`;\n    p.style.top = `${y}px",
    "`;\n    p.style.setProperty('--k', colors[i % colors.length]);\n    document.body.appendChild(p);\n    const angle = (Math.PI * 2 * i) / 26 + Math.random() * 0.4;\n    const dist = 60 + Math.random() * 90",
    ";\n    const dx = Math.cos(angle) * dist;\n    const dy = Math.sin(angle) * dist - 40;\n    const spin = (Math.random() * 2 - 1) * 540;\n    p.animate(\n      [\n        { transform: 'translate(-50%,-50%) r",
    "otate(0deg) scale(1)', opacity: 1 },\n        { transform: `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) rotate(${spin / 2}deg) scale(1)`, opacity: 1, offset: 0.55 },\n        { transform: `tra",
    "nslate(calc(-50% + ${dx * 1.2}px), calc(-50% + ${dy + 120}px)) rotate(${spin}deg) scale(.6)`, opacity: 0 },\n      ],\n      { duration: 1100 + Math.random() * 500, easing: 'cubic-bezier(.2,.7,.3,1)' },",
    "\n    ).onfinish = () => p.remove();\n  }\n}\n\n// ---------- dialog (confirm) ----------\n\nexport function askPin({ title, message, ok = 'Set this PIN', cancel = 'Never mind' }) {\n  const dlg = document.ge",
    'tElementById(\'dialog\');\n  dlg.innerHTML = String(html`<form method="dialog" class="dlg">\n      <h2 class="dlg-title">${title}</h2>\n      ${message ? html`<p>${message}</p>` : \'\'}\n      <label class="f',
    'ield"><span>Temporary PIN <small>4 to 8 numbers. Tell them this PIN.</small></span>\n        <input class="pin-input" name="pin" type="password" inputmode="numeric" pattern="[0-9]*" minlength="4" maxle',
    'ngth="8" autocomplete="new-password" required autofocus>\n      </label>\n      <div class="dlg-actions">\n        <button class="btn" value="cancel" formnovalidate>${cancel}</button>\n        <button cla',
    `ss="btn btn-pine" value="ok">\${ok}</button>
      </div>
    </form>\`);
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => {
      if (dlg.returnValue !== 'ok') return resolve`,
    `(null);
      resolve(dlg.querySelector('input[name="pin"]')?.value || '');
    }, { once: true });
    dlg.showModal();
    dlg.querySelector('input[name="pin"]')?.focus();
  });
}

export function c`,
    `onfirmDialog({ title, message, ok = 'Yes', cancel = 'Never mind', danger = false }) {
  const dlg = document.getElementById('dialog');
  dlg.innerHTML = String(html\`<form method="dialog" class="dlg">
`,
    '      <h2 class="dlg-title">${title}</h2>\n      ${message ? html`<p>${message}</p>` : \'\'}\n      <div class="dlg-actions">\n        <button class="btn" value="cancel">${cancel}</button>\n        <button ',
    `class="btn \${danger ? 'btn-red' : 'btn-pine'}" value="ok" autofocus>\${ok}</button>
      </div>
    </form>\`);
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => resolve(dlg.r`,
    "eturnValue === 'ok'), { once: true });\n    dlg.showModal();\n  });\n}\n"
  ].join(""),
  "/manifest.webmanifest": [
    '{\n  "name": "Family Santa",\n  "short_name": "Family Santa",\n  "description": "The family Christmas wish list that keeps a secret.",\n  "start_url": "/",\n  "display": "standalone",\n  "background_color":',
    ' "#f6eedd",\n  "theme_color": "#c63a2e",\n  "icons": [{ "src": "/favicon.svg", "sizes": "any", "type": "image/svg+xml" }]\n}\n'
  ].join("")
};

// lib/app.js
function findPublicDir() {
  const candidates = [path2.resolve(process.cwd(), "public")];
  try {
    const here = path2.dirname(fileURLToPath(import.meta.url));
    candidates.push(path2.resolve(here, "..", "public"), path2.resolve(here, "public"));
  } catch {
  }
  for (const dir of candidates) {
    try {
      if (existsSync(path2.join(dir, "index.html"))) return dir;
    } catch {
    }
  }
  return candidates[0];
}
var PUBLIC_DIR = findPublicDir();
var COLORS = ["cranberry", "pine", "gold", "frost", "plum", "ember", "spruce", "berry", "slate", "cocoa"];
var STATUSES = ["dibs", "bought", "wrapped"];
var SECRET_EVENTS = /* @__PURE__ */ new Set(["dibs", "chipin", "surprise", "bought", "wrapped"]);
var SESSION_MS = 60 * 24 * 60 * 60 * 1e3;
var COOKIE = "fs_session";
var MAX_ITEMS_PER_MEMBER = 150;
var MAX_MEMBERS = 80;
var ACTIVITY_PER_FAMILY = 300;
var MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".txt": "text/plain; charset=utf-8"
};
var SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'"
  ].join("; ")
};
var HttpError = class extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
};
var bad = (msg) => new HttpError(400, msg);
var notFound = (msg = "Couldn't find that. Maybe an elf moved it?") => new HttpError(404, msg);
var forbidden = (msg = "That's not yours to touch.") => new HttpError(403, msg);
var unauthorized = () => new HttpError(401, "Sign in first.");
function text(value, field, max, { required = false, multiline = false } = {}) {
  if (value == null) value = "";
  if (typeof value !== "string" && typeof value !== "number") throw bad(`${field} should be text.`);
  let s = String(value).trim();
  s = multiline ? s.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n") : s.replace(/\s+/g, " ");
  if (required && !s) throw bad(`${field} can't be empty.`);
  if (s.length > max) throw bad(`${field} is a bit long. Keep it under ${max} characters.`);
  return s;
}
function cleanUrl(value) {
  if (value == null || value === "") return "";
  if (typeof value !== "string") throw bad("That link looks odd.");
  let s = value.trim();
  if (!s) return "";
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s.replace(/^\/+/, "")}`;
  let u;
  try {
    u = new URL(s);
  } catch {
    throw bad("That link doesn't look right. Try copying it again?");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw bad("Links need to start with http:// or https://");
  const out = u.toString();
  if (out.length > 2e3) throw bad("That link is enormous. Try a shorter one?");
  return out;
}
function cleanPrice(value) {
  if (value == null || value === "") return null;
  const n = typeof value === "number" ? value : parseFloat(String(value).replace(/[^0-9.]/g, ""));
  if (!Number.isFinite(n) || n < 0 || n > 1e6) throw bad("That price doesn't look right.");
  return Math.round(n * 100) / 100;
}
function cleanPin(value, field = "PIN") {
  const s = String(value ?? "").trim();
  if (!/^\d{4,8}$/.test(s)) throw bad(`${field} should be 4 to 8 numbers.`);
  return s;
}
var cleanColor = (value) => COLORS.includes(value) ? value : COLORS[0];
function cleanWant(value) {
  const n = Number(value);
  return n === 1 || n === 3 ? n : 2;
}
function send(res, status, body, headers = {}) {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers
  });
  res.end(json);
}
function parseCookies(header = "") {
  const out = {};
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    try {
      out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
    }
  }
  return out;
}
async function readJson(req) {
  const type = req.headers["content-type"] || "";
  if (!type.toLowerCase().startsWith("application/json")) throw new HttpError(415, "Send JSON, please.");
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) throw new HttpError(413, "Whoa, that's a lot of text.");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw bad("Couldn't read that request.");
  }
}
function createApp({ store: store2, secureCookies, limits: limits2 } = {}) {
  const db = store2.data;
  const guard = limits2 || createLimits();
  const familyByCode = (code) => {
    const c = String(code || "").trim().toUpperCase();
    let found = null;
    for (const family of Object.values(db.families)) if (family.code === c) found = family;
    return found;
  };
  const membersOf = (familyId) => Object.values(db.members).filter((m) => m.familyId === familyId);
  const itemsOf = (memberId) => Object.values(db.items).filter((i) => i.ownerId === memberId).sort((a, b) => a.createdAt - b.createdAt);
  const claimsIn = (familyId) => Object.values(db.claims).filter((c) => c.familyId === familyId);
  const claimForItem = (itemId) => Object.values(db.claims).find((c) => c.itemId === itemId) || null;
  const isOrganizer = (member) => db.families[member.familyId]?.organizerIds.includes(member.id);
  const visibleTo = (claim, viewer) => claim.familyId === viewer.familyId && claim.recipientId !== viewer.id;
  function memberInFamily(id, viewer) {
    const m = db.members[id];
    if (!m || m.familyId !== viewer.familyId) throw notFound("That person isn't in your family workshop.");
    return m;
  }
  function itemInFamily(id, viewer) {
    const it = db.items[id];
    if (!it || it.familyId !== viewer.familyId) throw notFound("That wish has vanished. Maybe it was removed?");
    return it;
  }
  function visibleClaim(id, viewer) {
    const c = db.claims[id];
    if (!c || !visibleTo(c, viewer)) throw notFound("That gift is gone. Someone may have un-dibsed it.");
    return c;
  }
  const canEditList = (owner, viewer) => owner.familyId === viewer.familyId && (owner.id === viewer.id || owner.managed);
  const memberOut = (m) => ({
    id: m.id,
    name: m.name,
    color: m.color,
    managed: !!m.managed,
    organizer: !!isOrganizer(m),
    needsPin: !m.managed && !m.pinHash
  });
  const familyOut = (f) => ({ id: f.id, name: f.name, code: f.code, organizerIds: [...f.organizerIds] });
  const itemOut = (it) => ({
    id: it.id,
    ownerId: it.ownerId,
    title: it.title,
    url: it.url,
    price: it.price,
    notes: it.notes,
    want: it.want,
    createdAt: it.createdAt,
    updatedAt: it.updatedAt
  });
  function claimOut(c, viewer) {
    const item = c.itemId ? db.items[c.itemId] : null;
    return {
      id: c.id,
      kind: c.kind,
      itemId: c.itemId,
      recipientId: c.recipientId,
      giverIds: [...c.giverIds],
      mine: c.giverIds.includes(viewer.id),
      status: c.status,
      title: item ? item.title : c.title,
      url: item ? item.url : c.url,
      price: c.price ?? item?.price ?? null,
      note: c.note,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
      orphanedFrom: c.orphanedFrom || null,
      wishChangedSinceDibs: !!(item && item.updatedAt > Math.max(c.createdAt, c.ackAt || 0))
    };
  }
  function bootstrap(viewer) {
    const fam = db.families[viewer.familyId];
    return {
      me: memberOut(viewer),
      family: familyOut(fam),
      members: membersOf(fam.id).map(memberOut)
    };
  }
  function log(viewer, type, { recipientId = null, title = "" } = {}) {
    db.activity.push({
      id: newId(),
      familyId: viewer.familyId,
      at: Date.now(),
      type,
      actorId: viewer.id,
      recipientId,
      title
    });
    const mine = db.activity.filter((a) => a.familyId === viewer.familyId);
    if (mine.length > ACTIVITY_PER_FAMILY) {
      const drop = new Set(mine.slice(0, mine.length - ACTIVITY_PER_FAMILY).map((a) => a.id));
      db.activity = db.activity.filter((a) => !drop.has(a.id));
    }
  }
  const isSecure = (req) => secureCookies ?? (req.headers["x-forwarded-proto"] === "https" || !!req.socket.encrypted);
  function startSession(req, member) {
    const token = newToken();
    db.sessions[hashToken(token)] = { memberId: member.id, createdAt: Date.now() };
    const parts = [`${COOKIE}=${token}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${SESSION_MS / 1e3}`];
    if (isSecure(req)) parts.push("Secure");
    return { "Set-Cookie": parts.join("; ") };
  }
  const clearCookie = () => ({ "Set-Cookie": `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` });
  function sessionMember(req) {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    if (!token) return null;
    const key = hashToken(token);
    const s = db.sessions[key];
    if (!s) return null;
    const m = db.members[s.memberId];
    if (!m || Date.now() - s.createdAt > SESSION_MS) {
      delete db.sessions[key];
      store2.save();
      return null;
    }
    return { member: m, key };
  }
  function dropSessionsFor(memberId) {
    for (const [k, s] of Object.entries(db.sessions)) if (s.memberId === memberId) delete db.sessions[k];
  }
  const tooManyWorkshops = () => new HttpError(429, "Too many new workshops from this network. Try again in about an hour.");
  const tooManyLookups = () => new HttpError(429, "Too many code tries from this network. Take a cocoa break and try again in a few minutes.");
  async function limitCreate(req) {
    if (!await guard.allowCreate(clientIp(req))) throw tooManyWorkshops();
  }
  async function limitLookup(req) {
    if (!await guard.allowLookup(clientIp(req))) throw tooManyLookups();
  }
  async function checkLock(memberId) {
    const lock = await guard.pinLock(memberId);
    if (lock) throw new HttpError(429, `Too many wrong guesses. Take a cocoa break and try again in ${lock.mins} min.`);
  }
  function recordFail(memberId) {
    return guard.recordPinFail(memberId);
  }
  function uniqueName(familyId, name, exceptId = null) {
    const taken = membersOf(familyId).some((m) => m.id !== exceptId && m.name.toLowerCase() === name.toLowerCase());
    if (taken) throw new HttpError(409, `There's already a ${name} here. If that's you, sign in instead. Otherwise add a last initial.`);
  }
  function removeGiver(claim, memberId) {
    claim.giverIds = claim.giverIds.filter((g) => g !== memberId);
    if (!claim.giverIds.length) delete db.claims[claim.id];
  }
  const routes = [];
  const route = (method, pattern, handler, { auth = true } = {}) => {
    const keys = [];
    const re = new RegExp(`^${pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), "([^/]+)"))}$`);
    routes.push({ method, re, keys, handler, auth });
  };
  route("GET", "/api/session", ({ viewer }) => viewer ? bootstrap(viewer) : { me: null }, { auth: false });
  route(
    "GET",
    "/api/health",
    () => ({
      storage: store2.storage === "upstash" ? "upstash" : store2.storage === "file" ? "file" : "memory",
      sharedHost: store2.sharedHost === true,
      backup: store2.backup === true,
      detail: store2.detail || "ok",
      ...store2.upstashStatus ? { upstashStatus: store2.upstashStatus } : {}
    }),
    { auth: false }
  );
  route(
    "POST",
    "/api/families",
    async ({ body, req }) => {
      await limitCreate(req);
      const familyName = text(body.familyName, "Family name", 60, { required: true });
      const name = text(body.name, "Your name", 40, { required: true });
      const pin = cleanPin(body.pin);
      const family = {
        id: newId(),
        code: newFamilyCode((c) => !!familyByCode(c)),
        name: familyName,
        createdAt: Date.now(),
        organizerIds: []
      };
      const member = { id: newId(), familyId: family.id, name, color: cleanColor(body.color), managed: false, createdAt: Date.now() };
      const { salt, hash } = hashPin(pin);
      member.pinSalt = salt;
      member.pinHash = hash;
      family.organizerIds.push(member.id);
      db.families[family.id] = family;
      db.members[member.id] = member;
      log(member, "started");
      return { status: 201, body: bootstrap(member), headers: startSession(req, member) };
    },
    { auth: false }
  );
  route(
    "GET",
    "/api/families/:code",
    async ({ params, req }) => {
      await limitLookup(req);
      const fam = familyByCode(params.code);
      if (!fam) throw notFound("No workshop with that code. Double-check it with whoever sent it?");
      return {
        family: { name: fam.name, code: fam.code },
        members: membersOf(fam.id).filter((m) => !m.managed).sort((a, b) => a.name.localeCompare(b.name)).map((m) => ({ id: m.id, name: m.name, color: m.color, needsPin: !m.pinHash }))
      };
    },
    { auth: false }
  );
  route(
    "POST",
    "/api/families/:code/join",
    async ({ params, body, req }) => {
      await limitLookup(req);
      const fam = familyByCode(params.code);
      if (!fam) throw notFound("No workshop with that code.");
      if (membersOf(fam.id).length >= MAX_MEMBERS) throw bad("This workshop is full! That's a big family.");
      const name = text(body.name, "Your name", 40, { required: true });
      uniqueName(fam.id, name);
      const pin = cleanPin(body.pin);
      const { salt, hash } = hashPin(pin);
      const member = {
        id: newId(),
        familyId: fam.id,
        name,
        color: cleanColor(body.color),
        managed: false,
        createdAt: Date.now(),
        pinSalt: salt,
        pinHash: hash
      };
      db.members[member.id] = member;
      log(member, "joined");
      return { status: 201, body: bootstrap(member), headers: startSession(req, member) };
    },
    { auth: false }
  );
  route(
    "POST",
    "/api/families/:code/login",
    async ({ params, body, req }) => {
      await limitLookup(req);
      const fam = familyByCode(params.code);
      if (!fam) throw notFound("No workshop with that code.");
      const m = db.members[String(body.memberId || "")];
      if (!m || m.familyId !== fam.id || m.managed) throw notFound("Couldn't find you in this family.");
      const pin = cleanPin(body.pin);
      if (!m.pinHash) {
        throw new HttpError(401, "Ask an organizer to set a PIN for you.");
      }
      await checkLock(m.id);
      if (!verifyPin(pin, m.pinSalt, m.pinHash)) {
        await recordFail(m.id);
        throw new HttpError(401, "That PIN didn't work. Nice try, though.");
      }
      await guard.clearPin(m.id);
      return { body: bootstrap(m), headers: startSession(req, m) };
    },
    { auth: false }
  );
  route(
    "POST",
    "/api/logout",
    ({ session }) => {
      if (session) delete db.sessions[session.key];
      return { body: { ok: true }, headers: clearCookie() };
    },
    { auth: false }
  );
  route("GET", "/api/overview", ({ viewer }) => {
    const fam = db.families[viewer.familyId];
    const claims = claimsIn(fam.id);
    const claimedItemIds = new Set(claims.filter((c) => c.itemId).map((c) => c.itemId));
    const members = membersOf(fam.id).map((m) => {
      const out = memberOut(m);
      const items = itemsOf(m.id);
      out.wishCount = items.length;
      if (m.id !== viewer.id) {
        out.openCount = items.filter((i) => !claimedItemIds.has(i.id)).length;
        out.surpriseCount = claims.filter((c) => c.kind === "surprise" && c.recipientId === m.id).length;
      }
      return out;
    });
    const mine = claims.filter((c) => c.giverIds.includes(viewer.id)).map((c) => claimOut(c, viewer));
    const activity = db.activity.filter((a) => a.familyId === fam.id && !(SECRET_EVENTS.has(a.type) && a.recipientId === viewer.id)).slice(-30).reverse();
    return { ...bootstrap(viewer), members, sleigh: mine, activity };
  });
  route("GET", "/api/members/:id", ({ viewer, params }) => {
    const m = memberInFamily(params.id, viewer);
    const shielded = m.id === viewer.id;
    const items = itemsOf(m.id).map((it) => {
      const out = itemOut(it);
      if (!shielded) {
        const c = claimForItem(it.id);
        out.claim = c && visibleTo(c, viewer) ? claimOut(c, viewer) : null;
      }
      return out;
    });
    const surprises = shielded ? [] : claimsIn(viewer.familyId).filter((c) => c.kind === "surprise" && c.recipientId === m.id && visibleTo(c, viewer)).sort((a, b) => a.createdAt - b.createdAt).map((c) => claimOut(c, viewer));
    return { member: memberOut(m), shielded, canEdit: canEditList(m, viewer), items, surprises };
  });
  route("POST", "/api/members/:id/items", ({ viewer, params, body }) => {
    const owner = memberInFamily(params.id, viewer);
    if (!canEditList(owner, viewer)) throw forbidden("You can only add wishes to your own list. Try an off-list surprise instead!");
    if (itemsOf(owner.id).length >= MAX_ITEMS_PER_MEMBER) throw bad("That's a LOT of wishes. Santa's sleigh has a weight limit.");
    const now = Date.now();
    const item = {
      id: newId(),
      familyId: viewer.familyId,
      ownerId: owner.id,
      addedById: viewer.id,
      title: text(body.title, "Wish", 120, { required: true }),
      url: cleanUrl(body.url),
      price: cleanPrice(body.price),
      notes: text(body.notes, "Notes", 500, { multiline: true }),
      want: cleanWant(body.want),
      createdAt: now,
      updatedAt: now
    };
    db.items[item.id] = item;
    log(viewer, "wish", { recipientId: owner.id, title: item.title });
    return { status: 201, body: itemOut(item) };
  });
  route("PATCH", "/api/items/:id", ({ viewer, params, body }) => {
    const item = itemInFamily(params.id, viewer);
    if (!canEditList(db.members[item.ownerId], viewer)) throw forbidden();
    if ("title" in body) item.title = text(body.title, "Wish", 120, { required: true });
    if ("url" in body) item.url = cleanUrl(body.url);
    if ("price" in body) item.price = cleanPrice(body.price);
    if ("notes" in body) item.notes = text(body.notes, "Notes", 500, { multiline: true });
    if ("want" in body) item.want = cleanWant(body.want);
    item.updatedAt = Date.now();
    return { body: itemOut(item) };
  });
  route("DELETE", "/api/items/:id", ({ viewer, params }) => {
    const item = itemInFamily(params.id, viewer);
    if (!canEditList(db.members[item.ownerId], viewer)) throw forbidden();
    const c = claimForItem(item.id);
    if (c) {
      Object.assign(c, {
        kind: "surprise",
        itemId: null,
        title: item.title,
        url: item.url,
        price: c.price ?? item.price,
        orphanedFrom: item.title,
        updatedAt: Date.now()
      });
    }
    delete db.items[item.id];
    return { body: { ok: true } };
  });
  route("POST", "/api/items/:id/dibs", ({ viewer, params }) => {
    const item = itemInFamily(params.id, viewer);
    if (item.ownerId === viewer.id) throw bad("You can't call dibs on your own wish, silly.");
    const existing = claimForItem(item.id);
    if (existing) {
      const who = existing.giverIds.map((g) => db.members[g]?.name).filter(Boolean).join(" & ") || "Someone";
      throw new HttpError(409, existing.giverIds.includes(viewer.id) ? "You already called dibs on this one." : `Too slow! ${who} already called dibs on this one.`);
    }
    const now = Date.now();
    const claim = {
      id: newId(),
      familyId: viewer.familyId,
      kind: "item",
      itemId: item.id,
      recipientId: item.ownerId,
      giverIds: [viewer.id],
      status: "dibs",
      title: "",
      url: "",
      price: null,
      note: "",
      createdAt: now,
      updatedAt: now
    };
    db.claims[claim.id] = claim;
    log(viewer, "dibs", { recipientId: item.ownerId, title: item.title });
    return { status: 201, body: claimOut(claim, viewer) };
  });
  route("POST", "/api/members/:id/surprises", ({ viewer, params, body }) => {
    const recipient = memberInFamily(params.id, viewer);
    if (recipient.id === viewer.id) throw bad("Buying yourself a surprise? Bold. But no.");
    const now = Date.now();
    const claim = {
      id: newId(),
      familyId: viewer.familyId,
      kind: "surprise",
      itemId: null,
      recipientId: recipient.id,
      giverIds: [viewer.id],
      status: STATUSES.includes(body.status) ? body.status : "dibs",
      title: text(body.title, "Gift", 120, { required: true }),
      url: cleanUrl(body.url),
      price: cleanPrice(body.price),
      note: text(body.note, "Note", 300, { multiline: true }),
      createdAt: now,
      updatedAt: now
    };
    db.claims[claim.id] = claim;
    log(viewer, "surprise", { recipientId: recipient.id, title: claim.title });
    return { status: 201, body: claimOut(claim, viewer) };
  });
  route("POST", "/api/claims/:id/chip-in", ({ viewer, params }) => {
    const c = visibleClaim(params.id, viewer);
    if (c.giverIds.includes(viewer.id)) throw bad("You're already in on this one.");
    c.giverIds.push(viewer.id);
    c.updatedAt = Date.now();
    log(viewer, "chipin", { recipientId: c.recipientId, title: claimOut(c, viewer).title });
    return { body: claimOut(c, viewer) };
  });
  route("PATCH", "/api/claims/:id", ({ viewer, params, body }) => {
    const c = visibleClaim(params.id, viewer);
    if (!c.giverIds.includes(viewer.id)) throw forbidden("That's someone else's gift to manage.");
    if ("status" in body) {
      if (!STATUSES.includes(body.status)) throw bad("Unknown status.");
      if (body.status !== c.status && body.status !== "dibs") {
        log(viewer, body.status, { recipientId: c.recipientId, title: claimOut(c, viewer).title });
      }
      c.status = body.status;
    }
    if (body.ack) c.ackAt = Date.now();
    if ("note" in body) c.note = text(body.note, "Note", 300, { multiline: true });
    if ("price" in body) c.price = cleanPrice(body.price);
    if (c.kind === "surprise") {
      if ("title" in body) c.title = text(body.title, "Gift", 120, { required: true });
      if ("url" in body) c.url = cleanUrl(body.url);
    }
    c.updatedAt = Date.now();
    return { body: claimOut(c, viewer) };
  });
  route("DELETE", "/api/claims/:id", ({ viewer, params }) => {
    const c = visibleClaim(params.id, viewer);
    if (!c.giverIds.includes(viewer.id)) throw forbidden("That's someone else's gift.");
    removeGiver(c, viewer.id);
    return { body: { ok: true } };
  });
  route("GET", "/api/sleigh", ({ viewer }) => ({
    gifts: claimsIn(viewer.familyId).filter((c) => c.giverIds.includes(viewer.id) && visibleTo(c, viewer)).sort((a, b) => a.createdAt - b.createdAt).map((c) => claimOut(c, viewer)),
    members: membersOf(viewer.familyId).map(memberOut)
  }));
  route("POST", "/api/members", ({ viewer, body }) => {
    if (membersOf(viewer.familyId).length >= MAX_MEMBERS) throw bad("This workshop is full!");
    const name = text(body.name, "Name", 40, { required: true });
    uniqueName(viewer.familyId, name);
    const m = {
      id: newId(),
      familyId: viewer.familyId,
      name,
      color: cleanColor(body.color),
      managed: true,
      addedById: viewer.id,
      createdAt: Date.now()
    };
    db.members[m.id] = m;
    log(viewer, "added", { recipientId: m.id, title: m.name });
    return { status: 201, body: memberOut(m) };
  });
  route("PATCH", "/api/members/:id", ({ viewer, params, body }) => {
    const m = memberInFamily(params.id, viewer);
    if (!(m.id === viewer.id || m.managed || isOrganizer(viewer))) throw forbidden();
    if ("name" in body) {
      const name = text(body.name, "Name", 40, { required: true });
      uniqueName(m.familyId, name, m.id);
      m.name = name;
    }
    if ("color" in body) m.color = cleanColor(body.color);
    return { body: memberOut(m) };
  });
  route("DELETE", "/api/members/:id", ({ viewer, params }) => {
    const m = memberInFamily(params.id, viewer);
    if (m.id === viewer.id) throw bad("You can't remove yourself. Ask another organizer.");
    if (!isOrganizer(viewer) && !(m.managed && m.addedById === viewer.id)) throw forbidden("Only organizers can remove people.");
    const fam = db.families[m.familyId];
    for (const it of itemsOf(m.id)) delete db.items[it.id];
    for (const c of claimsIn(fam.id)) {
      if (c.recipientId === m.id) delete db.claims[c.id];
      else if (c.giverIds.includes(m.id)) removeGiver(c, m.id);
    }
    dropSessionsFor(m.id);
    fam.organizerIds = fam.organizerIds.filter((id) => id !== m.id);
    delete db.members[m.id];
    return { body: { ok: true } };
  });
  route("POST", "/api/members/:id/reset-pin", async ({ viewer, params, body }) => {
    if (!isOrganizer(viewer)) throw forbidden("Only organizers can reset PINs.");
    const m = memberInFamily(params.id, viewer);
    if (m.managed) throw bad("They don't log in, so there's no PIN to reset.");
    if (m.id === viewer.id) throw bad("Change your own PIN in your profile instead.");
    const pin = cleanPin(body.pin, "Temporary PIN");
    const { salt, hash } = hashPin(pin);
    m.pinSalt = salt;
    m.pinHash = hash;
    dropSessionsFor(m.id);
    await guard.clearPin(m.id);
    return { body: memberOut(m) };
  });
  route("POST", "/api/members/:id/organizer", ({ viewer, params, body }) => {
    if (!isOrganizer(viewer)) throw forbidden("Only organizers can do that.");
    const m = memberInFamily(params.id, viewer);
    if (m.managed) throw bad("They don't log in, so they can't organize.");
    const fam = db.families[m.familyId];
    if (body.value) {
      if (!fam.organizerIds.includes(m.id)) fam.organizerIds.push(m.id);
    } else {
      if (m.id === viewer.id && fam.organizerIds.length === 1) throw bad("Someone has to run the workshop! Make another organizer first.");
      fam.organizerIds = fam.organizerIds.filter((id) => id !== m.id);
    }
    return { body: memberOut(m) };
  });
  route("POST", "/api/me/pin", async ({ viewer, body, session }) => {
    const current = cleanPin(body.currentPin, "Current PIN");
    const next = cleanPin(body.newPin, "New PIN");
    await checkLock(viewer.id);
    if (!verifyPin(current, viewer.pinSalt, viewer.pinHash)) {
      await recordFail(viewer.id);
      throw new HttpError(401, "Your current PIN didn't match.");
    }
    const { salt, hash } = hashPin(next);
    viewer.pinSalt = salt;
    viewer.pinHash = hash;
    for (const [k, s] of Object.entries(db.sessions)) if (s.memberId === viewer.id && k !== session.key) delete db.sessions[k];
    return { body: { ok: true } };
  });
  route("PATCH", "/api/family", ({ viewer, body }) => {
    if (!isOrganizer(viewer)) throw forbidden("Only organizers can rename the family.");
    const fam = db.families[viewer.familyId];
    if ("name" in body) fam.name = text(body.name, "Family name", 60, { required: true });
    return { body: familyOut(fam) };
  });
  async function serveStatic(req, res, pathname) {
    let rel = decodeURIComponent(pathname);
    if (rel.includes("\0") || rel.split("/").includes("..")) return send(res, 404, { error: "Not found" });
    if (rel === "/" || !path2.extname(rel)) rel = "/index.html";
    let bytes = null;
    let etag = null;
    const file = path2.resolve(PUBLIC_DIR, `.${rel}`);
    if (file.startsWith(PUBLIC_DIR + path2.sep)) {
      try {
        const info = await stat(file);
        if (info.isFile()) {
          bytes = await readFile(file);
          etag = `"${info.size.toString(36)}-${info.mtimeMs.toString(36)}"`;
        }
      } catch {
      }
    }
    if (!bytes && Object.hasOwn(STATIC_FILES, rel)) {
      bytes = Buffer.from(STATIC_FILES[rel]);
      etag = `"${bytes.length.toString(36)}-pack"`;
    }
    if (!bytes) return send(res, 404, { error: "Not found" });
    const headers = {
      ...SECURITY_HEADERS,
      "Content-Type": MIME[path2.extname(rel)] || "application/octet-stream",
      "Cache-Control": "no-cache",
      ETag: etag
    };
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    res.writeHead(200, headers);
    if (req.method === "HEAD") return res.end();
    res.end(bytes);
  }
  return async function handle(req, res) {
    let pathname;
    try {
      pathname = new URL(req.url, "http://x").pathname;
    } catch {
      return send(res, 400, { error: "Bad URL" });
    }
    if (!pathname.startsWith("/api/")) {
      if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "Method not allowed" });
      try {
        return await serveStatic(req, res, pathname);
      } catch (err) {
        if (err instanceof URIError) return send(res, 400, { error: "Bad URL" });
        console.error(err);
        return send(res, 500, { error: "Something broke." });
      }
    }
    if (store2.writable === false && req.method !== "GET" && req.method !== "HEAD") {
      return send(res, 503, { error: "The workshop is not connected to its shared database yet." });
    }
    const match = routes.map((r) => ({ r, m: r.method === req.method && pathname.match(r.re) })).find((x) => x.m);
    if (!match) return send(res, 404, { error: "No such page in the workshop." });
    try {
      const session = sessionMember(req);
      const viewer = session?.member || null;
      if (match.r.auth && !viewer) throw unauthorized();
      const params = Object.fromEntries(match.r.keys.map((k, i) => [k, decodeURIComponent(match.m[i + 1])]));
      const body = req.method === "GET" || req.method === "HEAD" ? {} : await readJson(req);
      const result = await match.r.handler({ req, viewer, session, params, body });
      if (req.method !== "GET") store2.save();
      if (store2.kind === "upstash redis") await store2.flush();
      const wrapped = result && typeof result === "object" && "body" in result ? result : { body: result };
      return send(res, wrapped.status || 200, wrapped.body, wrapped.headers);
    } catch (err) {
      if (err instanceof HttpError) return send(res, err.status, { error: err.message });
      if (err instanceof URIError) return send(res, 400, { error: "Bad URL" });
      console.error(err);
      return send(res, 500, { error: "Something broke in the workshop. Try again?" });
    }
  };
}

// lib/entry.js
var PORT = Number(process.env.PORT) || 3e3;
var HOST = process.env.HOST || "0.0.0.0";
var upstashUrl = (process.env.UPSTASH_REDIS_REST_URL || "").trim();
var upstashToken = (process.env.UPSTASH_REDIS_REST_TOKEN || "").trim();
var published = (process.env.CURSOR_APP_ID || "").trim() !== "" || process.env.NODE_ENV === "production";
if (process.env.RENDER === "true" && (!upstashUrl || !upstashToken)) {
  console.error(
    "[family-santa] Running on Render without Upstash. The free disk is wiped when the service restarts or spins down, so the wish list would disappear. Set both UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN."
  );
  process.exit(1);
}
if (upstashUrl) {
  console.log(
    upstashHostMatches(upstashUrl) ? "[family-santa] Upstash REST host matches the shared database." : "[family-santa] Upstash REST host does not match the shared database."
  );
}
function upstashFailure(err) {
  const status = Number(String(err?.message || "").match(/Upstash (\d+):/)?.[1] || 0);
  return status ? { detail: "rejected", upstashStatus: status } : { detail: "unreachable" };
}
var store;
var secretsMissing = !upstashUrl || !upstashToken;
if (published && secretsMissing) {
  console.error(
    "[family-santa] Production is missing UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN. Refusing to keep wishes in memory. Writes return 503."
  );
  store = await createStore({ memory: true, readOnly: true });
  store.detail = "missing";
} else {
  try {
    store = await createStore({
      dataDir: process.env.DATA_DIR || "./data",
      upstashUrl,
      upstashToken
    });
    store.detail = "ok";
  } catch (err) {
    const failure = upstashFailure(err);
    console.error(
      failure.upstashStatus ? `[family-santa] Upstash rejected (${failure.upstashStatus}). Refusing to keep wishes in memory. Writes return 503.` : "[family-santa] Upstash is unreachable. Refusing to keep wishes in memory. Writes return 503."
    );
    store = await createStore({ memory: true, readOnly: true });
    store.detail = failure.detail;
    if (failure.upstashStatus) store.upstashStatus = failure.upstashStatus;
  }
}
store.sharedHost = upstashHostMatches(upstashUrl);
var limits = createLimits(store.storage === "upstash" ? { upstashUrl, upstashToken } : {});
var server = http.createServer(createApp({ store, limits }));
server.on("error", (err) => {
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
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
