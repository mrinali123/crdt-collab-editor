// Load test: many fake users type into shared documents, and we measure what happens.
//
//   latency      how long until the other users receive a letter (p50 / p95 / p99)
//   delivery     did every op reach every other user?
//   convergence  do all users end with exactly the same text?
//   persist lag  how long until every op is saved in Postgres?
//
// It uses your real server over real WebSockets and your real CRDT code.
// It only talks to a server on THIS computer, and the server must run with
// rate limits off (they would otherwise cut the test off):
//
//   PowerShell:  $env:RATE_LIMITS="off"; npm start
//   (afterwards) Remove-Item Env:RATE_LIMITS
//
// Examples:
//   node --env-file=.env loadtest/run.js                        (5 users, 1 document, 30 s)
//   node --env-file=.env loadtest/run.js --docs 20 --users 5    (20 documents with 5 users each)
//   node --env-file=.env loadtest/run.js --ramp 2,5,10,20,40    (typing speed ladder)
//   node --env-file=.env loadtest/run.js --prefill 20000        (start with a 20,000-letter document)
//
// Options (all optional):
//   --users N        users per document (at least 2)                    default 5
//   --docs N         number of documents                                default 1
//   --rate N         letters per second per user (a fast typist ~ 6)    default 5
//   --seconds N      measured time                                      default 30
//   --warmup N       seconds before measuring starts                    default 5
//   --prefill N      letters the documents already contain              default 0
//   --ramp a,b,c     run once per rate, with fresh documents each time
//   --no-persist     skip the "wait until Postgres has everything" part
//   --persist-timeout N   give up waiting for Postgres after N seconds  default 300

import pg from "pg";
import { WebSocket } from "ws";
import { performance } from "node:perf_hooks";
import { createReplica, receiveOp, localInsert, localRemove, text } from "../core/crdt.js";

// ---------- options ----------
function parseArgs(argv) {
  const options = {
    url: "http://localhost:8080", users: 5, docs: 1, rate: 5, seconds: 30, warmup: 5,
    prefill: 0, ramp: null, persist: true, persistTimeout: 300,
  };
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i];
    const next = () => argv[++i];
    if (name === "--url") options.url = next();
    else if (name === "--users") options.users = Number(next());
    else if (name === "--docs") options.docs = Number(next());
    else if (name === "--rate") options.rate = Number(next());
    else if (name === "--seconds") options.seconds = Number(next());
    else if (name === "--warmup") options.warmup = Number(next());
    else if (name === "--prefill") options.prefill = Number(next());
    else if (name === "--ramp") options.ramp = next().split(",").map(Number);
    else if (name === "--persist-timeout") options.persistTimeout = Number(next());
    else if (name === "--no-persist") options.persist = false;
    else {
      console.log(`unknown option: ${name}`);
      process.exit(1);
    }
  }
  const numbers = [options.users, options.docs, options.rate, options.seconds, options.warmup, options.prefill, options.persistTimeout];
  if (numbers.some((n) => !Number.isFinite(n) || n < 0) || options.users < 2 || options.docs < 1 || options.rate <= 0 || options.seconds <= 0) {
    console.log("invalid option values (need users >= 2, docs >= 1, rate > 0, seconds > 0)");
    process.exit(1);
  }
  if (options.ramp && options.ramp.some((n) => !Number.isFinite(n) || n <= 0)) {
    console.log("--ramp needs positive numbers, like --ramp 2,5,10");
    process.exit(1);
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));

// Safety: this tool is only for a server on this computer.
const target = new URL(options.url);
if (!["localhost", "127.0.0.1", "[::1]"].includes(target.hostname)) {
  console.log(`Refusing to load-test ${target.hostname}: this tool only runs against localhost.`);
  process.exit(1);
}
const wsUrl = `ws://${target.host}`;

const pool = process.env.DATABASE_URL ? new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 }) : null;
if (!pool && (options.persist || options.prefill > 0)) {
  console.log("DATABASE_URL is not set. Start with: node --env-file=.env loadtest/run.js ...");
  console.log("(or add --no-persist, without --prefill, to run without the database)");
  process.exit(1);
}

const runId = Math.random().toString(36).slice(2, 8);
const PASSWORD = `Lt-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- helpers ----------
async function api(path, { method = "GET", body, cookie } = {}) {
  const response = await fetch(options.url + path, {
    method,
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (response.status === 429) {
    console.log("\nThe server answered 429 (rate limited). Stop it and start it with limits off:");
    console.log('  PowerShell:  $env:RATE_LIMITS="off"; npm start');
    process.exit(1);
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`${method} ${path} -> ${response.status} ${data.error || ""}`);
  }
  return { data, response };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return NaN;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

const fmt = (n, digits = 1) => (Number.isFinite(n) ? n.toFixed(digits) : "-");

// Run `work` for every item, `limit` at a time.
async function inParallel(items, limit, work) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await work(items[index], index);
      }
    })
  );
  return results;
}

// ---------- setup: accounts, documents ----------
async function registerUsers(count) {
  console.log(`creating ${count} test accounts (hashing passwords is slow on purpose)...`);
  return inParallel([...Array(count).keys()], 4, async (i) => {
    const email = `loadtest-${runId}-${i}@example.com`;
    const { data, response } = await api("/api/register", {
      method: "POST", body: { email, password: PASSWORD, name: `LT ${runId}-${i}` },
    });
    return { id: String(data.user.id), email, cookie: response.headers.getSetCookie()[0].split(";")[0] };
  });
}

// One document per group of users. The first user owns it and shares it with the others.
async function createDocuments(users, groupSize, prefill) {
  const groups = [];
  for (let start = 0; start < users.length; start += groupSize) {
    groups.push(users.slice(start, start + groupSize));
  }
  return inParallel(groups, 4, async (members, g) => {
    const owner = members[0];
    const { data } = await api("/api/documents", { method: "POST", cookie: owner.cookie, body: { title: `loadtest ${runId} #${g}` } });
    const docId = data.document.id;
    for (const member of members.slice(1)) {
      await api(`/api/documents/${docId}/members`, { method: "PUT", cookie: owner.cookie, body: { email: member.email, role: "editor" } });
    }
    if (prefill > 0) {
      await insertPrefill(docId, owner.id, prefill);
    }
    return { docId, members };
  });
}

// A document that already has `count` letters, written straight into the snapshots table
// (typing that many letters through the server would take hours: that is the point of this test).
async function insertPrefill(docId, ownerId, count) {
  const letters = [];
  const alphabet = "abcdefghijklmnopqrstuvwxyz     ";
  let previous = null;
  for (let i = 1; i <= count; i++) {
    const id = [`${ownerId}:prefill`, i];
    letters.push({ id, char: alphabet[(i * 7) % alphabet.length], after: previous, deleted: false });
    previous = id;
  }
  await pool.query(
    "INSERT INTO snapshots (doc_id, up_to_op_id, doc) VALUES ($1, 0, $2) ON CONFLICT (doc_id) DO UPDATE SET doc = EXCLUDED.doc, up_to_op_id = 0",
    [docId, JSON.stringify(letters)]
  );
}

// ---------- one fake user ----------
function createClient(user, docId, run) {
  const client = {
    user, docId,
    replica: createReplica(`${user.id}:lt${Math.random().toString(36).slice(2, 7)}`),
    ws: null, ready: null, cursor: null, stack: [], closeCode: null,
  };
  client.ready = new Promise((resolve, reject) => {
    client.ws = new WebSocket(`${wsUrl}/?doc=${encodeURIComponent(docId)}`, {
      headers: { Cookie: user.cookie, Origin: target.origin },
    });
    client.ws.on("unexpected-response", (request, response) => reject(new Error(`WebSocket refused: HTTP ${response.statusCode}`)));
    client.ws.on("error", () => {});
    client.ws.on("close", (code) => {
      client.closeCode = code;
      if (!run.finishing) run.disconnects++;
    });
    client.ws.on("message", (data) => {
      const arrived = performance.now();
      const message = JSON.parse(data.toString());
      if (message.type === "snapshot") {
        // A fresh user just takes the server's copy (the real page merges: see crdt-bench.js for what that costs).
        client.replica.doc = message.doc;
        client.replica.pending = [];
        resolve();
        return;
      }
      if (String(message.type).startsWith("presence")) {
        return;
      }
      const sent = run.sentAt.get(`${message.type}:${message.id[0]}:${message.id[1]}`);
      if (sent) {
        run.received++;
        if (sent.measured) {
          run.latencies.push(arrived - sent.time);
        }
      }
      receiveOp(client.replica, message);
    });
  });
  return client;
}

// One keystroke: usually a letter, sometimes a backspace, now and then a jump somewhere else.
function typeOne(client, run) {
  const replica = client.replica;
  let op;
  const roll = Math.random();
  if (roll < 0.03 && replica.doc.length > 0) {
    client.cursor = replica.doc[Math.floor(Math.random() * replica.doc.length)].id; // click somewhere else
    client.stack = [];
  }
  if (roll > 0.92 && client.stack.length > 0) {
    const { id, previous } = client.stack.pop();
    op = localRemove(replica, id);
    client.cursor = previous;
  } else {
    op = localInsert(replica, "abcdefghij klmnop"[Math.floor(Math.random() * 17)], client.cursor);
    client.stack.push({ id: op.id, previous: client.cursor });
    client.cursor = op.id;
  }
  if (client.ws.readyState !== WebSocket.OPEN) {
    run.notSent++;
    return;
  }
  run.sentAt.set(`${op.type}:${op.id[0]}:${op.id[1]}`, { time: performance.now(), measured: run.measuring });
  client.ws.send(JSON.stringify(op));
  run.sent++;
  run.sentPerDoc.set(client.docId, (run.sentPerDoc.get(client.docId) || 0) + 1);
  run.expectedDeliveries += run.groupSize - 1;
}

// ---------- one run ----------
async function runOnce(users, rate) {
  const run = {
    sentAt: new Map(), latencies: [], sent: 0, received: 0, expectedDeliveries: 0, notSent: 0,
    disconnects: 0, measuring: false, finishing: false, groupSize: options.users,
    sentPerDoc: new Map(),
  };

  const groups = await createDocuments(users, options.users, options.prefill);
  const clients = groups.flatMap((group) => group.members.map((member) => createClient(member, group.docId, run)));
  await Promise.all(clients.map((client) => client.ready));
  console.log(`${clients.length} users connected to ${groups.length} document(s); typing at ${rate} letters/s each`);

  // Everyone types; every 20 ms each user is "owed" rate*0.02 keystrokes.
  const tickMs = 20;
  let lastTick = performance.now();
  const carry = new Map(clients.map((client) => [client, Math.random()]));
  const timer = setInterval(() => {
    const now = performance.now();
    const seconds = (now - lastTick) / 1000;
    lastTick = now;
    for (const client of clients) {
      let owed = carry.get(client) + rate * seconds;
      while (owed >= 1) {
        owed -= 1;
        typeOne(client, run);
      }
      carry.set(client, owed);
    }
  }, tickMs);

  const cpuStart = process.cpuUsage();
  const wallStart = performance.now();
  if (options.warmup > 0) {
    await sleep(options.warmup * 1000);
  }
  run.measuring = true;
  await sleep(options.seconds * 1000);
  clearInterval(timer);
  const typingStopped = performance.now();
  const cpu = process.cpuUsage(cpuStart);
  const generatorCpu = ((cpu.user + cpu.system) / 1000 / (typingStopped - wallStart)) * 100;
  run.measuring = false;

  // Let the last ops arrive (up to 20 s), then compare everyone's text.
  const waitStart = performance.now();
  while (run.received < run.expectedDeliveries && performance.now() - waitStart < 20000) {
    await sleep(100);
  }
  await sleep(300);

  const texts = new Map();
  for (const client of clients) {
    if (!texts.has(client.docId)) texts.set(client.docId, []);
    texts.get(client.docId).push(text(client.replica));
  }
  let identicalDocs = 0;
  for (const list of texts.values()) {
    if (list.every((t) => t === list[0])) identicalDocs++;
  }

  run.finishing = true;
  for (const client of clients) client.ws.close();

  const sorted = run.latencies.slice().sort((a, b) => a - b);
  return {
    rate, run, groups, typingStopped, generatorCpu,
    totalRate: (users.length * rate),
    p50: percentile(sorted, 50), p95: percentile(sorted, 95), p99: percentile(sorted, 99),
    max: sorted[sorted.length - 1], samples: sorted.length,
    missing: run.expectedDeliveries - run.received,
    identicalDocs, docCount: groups.length,
    textLength: [...texts.values()][0][0].length,
  };
}

// Wait until Postgres holds every op that was sent. Returns timing information.
async function waitForPersist(docIds, expected, stoppedAt) {
  const count = async () => Number((await pool.query("SELECT count(*) AS n FROM ops WHERE doc_id = ANY($1)", [docIds])).rows[0].n);
  const first = await count();
  const atStop = { saved: first, backlog: expected - first };
  let saved = first;
  const started = performance.now();
  while (saved < expected && (performance.now() - started) / 1000 < options.persistTimeout) {
    await sleep(500);
    saved = await count();
  }
  const seconds = (performance.now() - stoppedAt) / 1000;
  return { atStop, saved, expected, seconds, finished: saved >= expected };
}

// ---------- main ----------
async function main() {
  const rates = options.ramp || [options.rate];
  const totalUsers = options.users * options.docs;
  console.log(`load test ${runId}: ${options.docs} document(s) x ${options.users} users, ${options.warmup}s warm-up + ${options.seconds}s measured per step`);
  if (options.prefill > 0) console.log(`documents start with ${options.prefill} letters`);

  const users = await registerUsers(totalUsers);
  const results = [];
  const allDocs = [];
  let totalSent = 0;
  let lastStopped = 0;

  for (const rate of rates) {
    const result = await runOnce(users, rate);
    results.push(result);
    result.groups.forEach((g) => allDocs.push(g.docId));
    totalSent += result.run.sent;
    lastStopped = result.typingStopped;

    console.log(
      `  rate ${rate}/s/user (${fmt(result.run.sent / (options.warmup + options.seconds), 0)} ops/s total): ` +
      `p50 ${fmt(result.p50)} ms, p95 ${fmt(result.p95)} ms, p99 ${fmt(result.p99)} ms, ` +
      `missing ${result.missing}, identical ${result.identicalDocs}/${result.docCount}`
    );
  }

  // ----- report -----
  console.log("\n==================== RESULT ====================");
  console.log(`setup: ${options.docs} document(s) x ${options.users} users, local server, prefilled letters: ${options.prefill}`);
  console.log("letters/s/user | ops/s total | samples  | p50 ms | p95 ms | p99 ms | max ms | missing | identical | disconnects | generator CPU");
  for (const r of results) {
    console.log(
      [
        String(r.rate).padStart(14),
        fmt(r.run.sent / (options.warmup + options.seconds), 0).padStart(11),
        String(r.samples).padStart(8),
        fmt(r.p50).padStart(6),
        fmt(r.p95).padStart(6),
        fmt(r.p99).padStart(6),
        fmt(r.max, 0).padStart(6),
        String(r.missing).padStart(7),
        `${r.identicalDocs}/${r.docCount}`.padStart(9),
        String(r.run.disconnects).padStart(11),
        `${fmt(r.generatorCpu, 0)}%`.padStart(12),
      ].join(" | ")
    );
  }
  if (results.some((r) => r.generatorCpu > 85)) {
    console.log("WARNING: the load generator itself used more than 85% of a CPU core. Latencies above may be");
    console.log("         partly the generator's fault, not the server's. Lower --users/--rate or run fewer docs.");
  }
  if (results.some((r) => r.missing > 0 || r.identicalDocs < r.docCount)) {
    console.log("PROBLEM: some ops never arrived or some users ended with different text. That is a correctness failure, not just slowness.");
  }

  if (options.persist) {
    console.log("\nwaiting for Postgres to hold every op (this is the 'persist lag')...");
    const persist = await waitForPersist(allDocs, totalSent, lastStopped);
    console.log(`  ops sent in total:          ${persist.expected}`);
    console.log(`  not yet saved when typing stopped: ${persist.atStop.backlog} (this much would be lost in a crash)`);
    if (persist.finished) {
      console.log(`  everything saved ${fmt(persist.seconds)} s after typing stopped`);
      if (persist.atStop.backlog >= 50 && persist.seconds > 1) {
        console.log(`  saving speed while catching up: about ${fmt(persist.atStop.backlog / persist.seconds, 0)} ops/s`);
      }
    } else {
      console.log(`  STILL NOT SAVED after ${fmt(persist.seconds, 0)} s: ${persist.expected - persist.saved} ops missing in Postgres`);
    }
  }

  console.log("\nTest accounts are named loadtest-*@example.com. Remove them with:");
  console.log("  node --env-file=.env loadtest/cleanup.js --yes");
  if (pool) await pool.end();
  process.exit(0);
}

main().catch((error) => {
  console.log(`load test failed: ${error.message}`);
  process.exit(1);
});