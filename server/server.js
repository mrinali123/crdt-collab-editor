import http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { createReplica, receiveOp } from "../core/crdt.js";
import { app, metricsAreEnabled } from "./app.js";
import { log } from "./log.js";
import { m, gauge, closeCodeLabel } from "./metrics.js";
import { getSessionFromCookieHeader } from "./auth.js";
import { DOC_ID_PATTERN } from "./documents-routes.js";
import { sessionEvents, accessEvents } from "./events.js";
import {
  limits, limiterStats, clientIp, takeBlockedCounts, MAX_SOCKETS_PER_USER, MAX_STRIKES_PER_CONNECTION,
} from "./ratelimit.js";
import {
  getDocumentAccess, saveOps, isTemporary, loadOps, loadSnapshot, saveSnapshot, closeDatabase,
  deleteExpiredSessions, poolStats,
} from "../db/db.js";

// Limits, so one bad client cannot eat the server's memory.
const MAX_MESSAGE_BYTES = 1024;
const MAX_LETTERS_PER_DOC = 200000;
const MAX_USER_ID_LENGTH = 64;
const MAX_COUNTER = 1_000_000_000;
const SNAPSHOT_EVERY = 500; // take a snapshot after this many saved ops
const MAX_BATCH = 500; // most ops written in one database statement
const MAX_SAVE_ATTEMPTS = 3; // a batch that keeps failing (database down) is given up after this many rounds

// The hosting platform tells us which port to use (PORT); on your laptop it is 8080.
const PORT = Number.parseInt(process.env.PORT || "8080", 10);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  log.fatal("config_invalid", { name: "PORT", hint: "PORT must be a number between 1 and 65535" });
  process.exit(1);
}

const httpServer = http.createServer(app);
// A proxy in front of us keeps connections open and reuses them. Node's default
// (5 s) would close them first now and then, and the proxy would answer 502.
// Ours must outlast the proxy's (usually about 60 s).
httpServer.keepAliveTimeout = 65 * 1000;
httpServer.headersTimeout = 66 * 1000;

// noServer: we check who is connecting ourselves (see the "upgrade" handler below)
// before handing the connection to the ws library.
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
const rooms = new Map(); // docId -> { replica, sockets, ready, saveQueue, unsaved, inFlight, draining, lastOpId, opsSinceSnapshot }

// Rooms that still have ops waiting to be written (this includes rooms already closed).
const savers = new Set();

// Saves of a room that just closed and may still be writing, per document.
// A new room for the same document waits for these before it loads.
const flushing = new Map();

let shuttingDown = false;
app.locals.isShuttingDown = () => shuttingDown;

// How many sockets each user has open right now (userId -> count).
const socketsOfUser = new Map();

// A normal client never sends an invalid message. Count them; too many and we hang up.
// `kind` is one of a small fixed set (it becomes a metric label), `extra` holds details for the log.
function strike(socket, kind, extra = {}) {
  log.warn("ws_strike", { kind, user: socket.session.user.id, doc: socket.docId, ...extra });
  m.wsStrikes.inc({ kind });
  socket.strikes = (socket.strikes || 0) + 1;
  if (socket.strikes >= MAX_STRIKES_PER_CONNECTION) {
    socket.close(4400, "too many invalid messages");
  }
}

// ---- presence (who is here, where their cursor is) ----
// Presence is temporary: it lives only in memory, is never saved, and is not a CRDT op.
// Everything about WHO it is comes from the session; the client only says where its cursor is.
let nextPresenceKey = 1;

function presenceOf(socket) {
  return {
    key: socket.presenceKey,
    user: String(socket.session.user.id),
    name: socket.session.user.name,
    at: socket.cursor, // letter id just before the cursor, null = start of text, missing = not known yet
  };
}

function sendToOthers(room, socket, message) {
  const text = JSON.stringify(message);
  for (const other of room.sockets) {
    if (other !== socket && other.readyState === WebSocket.OPEN) {
      other.send(text);
    }
  }
}

// Housekeeping: remove expired sessions now and then every hour.
async function cleanUpSessions() {
  try {
    const removed = await deleteExpiredSessions();
    if (removed > 0) {
      log.info("sessions_cleaned", { count: removed });
    }
  } catch (error) {
    log.error("session_cleanup_failed", { error });
  }
}

function openRoom(docId) {
  const room = {
    replica: createReplica("server"),
    sockets: new Set(),
    ready: null,
    saveQueue: null,
    unsaved: [],           // ops waiting to be written to the database, oldest first
    inFlight: 0,           // how many ops are being written right now
    draining: false,       // true while a writer is running for this room
    lastOpId: null,        // position of the newest op in the saved log
    opsSinceSnapshot: 0,
  };

  const earlierSaves = flushing.get(docId) || Promise.resolve();
  room.ready = earlierSaves
    .then(async () => {
      const started = Date.now();

      // 1. start from the latest snapshot, if there is one
      const snapshot = await loadSnapshot(docId);
      const snapshotLetters = snapshot ? snapshot.doc.length : 0;
      if (snapshot) {
        room.replica.doc = snapshot.doc;
        room.lastOpId = snapshot.up_to_op_id;
      }

      // 2. replay only the ops saved after it
      const rows = await loadOps(docId, room.lastOpId || "0");
      for (const row of rows) {
        receiveOp(room.replica, row.op);
      }
      if (rows.length > 0) {
        room.lastOpId = rows[rows.length - 1].id;
      }
      room.opsSinceSnapshot = rows.length;

      const ms = Date.now() - started;
      m.roomLoadMs.observe(ms);
      log.info("room_loaded", { doc: docId, snapshotLetters, opsReplayed: rows.length, ms });
    });

  // New saves only start once loading has finished.
  room.saveQueue = room.ready.catch(() => {});
  return room;
}

// Save the current state of the document, marked with the log position it covers.
async function takeSnapshot(room, docId) {
  if (room.lastOpId === null || room.opsSinceSnapshot === 0) {
    return;
  }
  const started = Date.now();
  const bytes = await saveSnapshot(docId, room.lastOpId, room.replica.doc);
  room.opsSinceSnapshot = 0;
  const ms = Date.now() - started;
  m.snapshotMs.observe(ms);
  m.snapshotBytes.observe(bytes);
  log.debug("snapshot_saved", { doc: docId, letters: room.replica.doc.length, bytes, ms });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Saving works like a conveyor belt. New ops are put on room.unsaved. One writer per room
// takes everything that is waiting (up to MAX_BATCH) and writes it in ONE statement. While
// that statement is on its way to the database, new ops pile up, and the next round takes
// them all at once. Slow typing means batches of 1 (no delay); heavy load means big batches.
function saveInOrder(room, docId, op) {
  room.unsaved.push(op);
  if (room.draining) {
    return; // the writer that is already running will pick this op up
  }
  room.draining = true;
  savers.add(room);
  room.saveQueue = room.saveQueue.then(() => drain(room, docId));
}

async function drain(room, docId) {
  let failures = 0;
  while (room.unsaved.length > 0) {
    const batch = room.unsaved.splice(0, MAX_BATCH);
    room.inFlight = batch.length;
    const started = Date.now();
    try {
      room.lastOpId = await saveOps(docId, batch);
      room.inFlight = 0;
      failures = 0;
      room.opsSinceSnapshot += batch.length;
      m.opsSaved.inc({}, batch.length);
      m.saveBatchSize.observe(batch.length);
      m.saveMs.observe(Date.now() - started);
    } catch (error) {
      room.inFlight = 0;
      failures++;
      const temporary = isTemporary(error);
      m.saveFailures.inc({ kind: temporary ? "temporary" : "permanent" });
      if (temporary && failures < MAX_SAVE_ATTEMPTS && !shuttingDown) {
        // The database is having a bad moment: keep the ops (at the front, to keep the order) and try again.
        room.unsaved.unshift(...batch);
        log.warn("save_retry", { doc: docId, ops: batch.length, attempt: failures, error });
        await sleep(2000 * failures);
      } else {
        m.opsLost.inc({}, batch.length);
        log.error("ops_lost", { doc: docId, ops: batch.length, temporary, error });
        failures = 0;
      }
      continue;
    }
    if (room.opsSinceSnapshot >= SNAPSHOT_EVERY) {
      try {
        await takeSnapshot(room, docId);
      } catch (error) {
        log.error("snapshot_failed", { doc: docId, error });
      }
    }
  }
  // No await between the check above and these lines, so no op can slip in between.
  room.draining = false;
  savers.delete(room);
}

// Ops accepted from clients but not yet safely in the database (what a crash right now would lose).
function unsavedOps() {
  let total = 0;
  for (const room of savers) {
    total += room.unsaved.length + room.inFlight;
  }
  return total;
}

function isValidId(id) {
  return Array.isArray(id) && id.length === 2 &&
    typeof id[0] === "string" && id[0].length > 0 && id[0].length <= MAX_USER_ID_LENGTH &&
    Number.isInteger(id[1]) && id[1] > 0 && id[1] <= MAX_COUNTER;
}

function isValidOp(op) {
  if (typeof op !== "object" || op === null) return false;
  if (op.type === "insert") {
    return isValidId(op.id) &&
      typeof op.char === "string" && op.char.length === 1 &&
      (op.afterId === null || isValidId(op.afterId));
  }
  if (op.type === "remove") {
    return isValidId(op.id);
  }
  return false;
}

// A browser opens a WebSocket with a normal HTTP request asking to "upgrade".
// We check the site and the login cookie here, before any connection exists.
function refuse(socket, status, reason) {
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

// Browsers always send "Origin" (which site's page is connecting). It must be our own site.
function isOurOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) {
    return false;
  }
  try {
    return new URL(origin).host === request.headers.host;
  } catch {
    return false;
  }
}

httpServer.on("upgrade", async (request, socket, head) => {
  socket.on("error", () => {}); // a broken handshake must never crash the server

  // Cheapest check first: too many connection attempts from this IP?
  if (!limits.wsConnect.consume(clientIp(request)).allowed) {
    m.wsRefused.inc({ reason: "rate_limited" });
    return refuse(socket, 429, "Too Many Requests");
  }

  if (!isOurOrigin(request)) {
    log.warn("ws_refused", { reason: "bad_origin", ip: clientIp(request) });
    m.wsRefused.inc({ reason: "bad_origin" });
    return refuse(socket, 403, "Forbidden");
  }

  let session;
  try {
    session = await getSessionFromCookieHeader(request.headers.cookie);
  } catch (error) {
    log.error("ws_session_check_failed", { error });
    m.wsRefused.inc({ reason: "error" });
    return refuse(socket, 500, "Internal Server Error");
  }
  if (!session) {
    log.info("ws_refused", { reason: "not_logged_in" });
    m.wsRefused.inc({ reason: "not_logged_in" });
    return refuse(socket, 401, "Unauthorized");
  }

  // Which document, and may this user open it? (The server decides; a made-up or
  // someone else's document looks the same: 404.)
  const docId = new URL(request.url, "http://localhost").searchParams.get("doc");
  if (!docId || !DOC_ID_PATTERN.test(docId)) {
    log.info("ws_refused", { reason: "bad_document", user: session.user.id });
    m.wsRefused.inc({ reason: "bad_document" });
    return refuse(socket, 404, "Not Found");
  }
  let access;
  try {
    access = await getDocumentAccess(docId, session.user.id);
  } catch (error) {
    log.error("ws_access_check_failed", { doc: docId, error });
    m.wsRefused.inc({ reason: "error" });
    return refuse(socket, 500, "Internal Server Error");
  }
  if (!access) {
    log.info("ws_refused", { reason: "no_access", user: session.user.id, doc: docId });
    m.wsRefused.inc({ reason: "no_access" });
    return refuse(socket, 404, "Not Found");
  }

  wss.handleUpgrade(request, socket, head, (ws) => {
    ws.session = session;   // who this connection is, decided by the server
    ws.docId = docId;       // which document, already checked
    ws.role = access.role;  // owner, editor or viewer
    wss.emit("connection", ws, request);
  });
});

// Close connections whose session is gone (logout / log out everywhere).
sessionEvents.on("session-ended", (tokenHash) => {
  for (const client of wss.clients) {
    if (client.session.tokenHash === tokenHash) {
      client.close(4401, "logged out");
    }
  }
});

sessionEvents.on("user-sessions-ended", (userId) => {
  for (const client of wss.clients) {
    if (String(client.session.user.id) === userId) {
      client.close(4401, "logged out");
    }
  }
});

// The owner changed or removed someone's access: close their connections to that
// document. The browser reconnects, and the handshake applies the new role (or refuses).
accessEvents.on("access-changed", (docId, userId) => {
  for (const client of wss.clients) {
    if (client.docId === docId && String(client.session.user.id) === userId) {
      client.close(4403, "your access to this document changed");
    }
  }
});

// Close connections that outlive their session's expiry date (no database needed).
setInterval(() => {
  for (const client of wss.clients) {
    if (Date.now() >= client.session.expiresAt.getTime()) {
      client.close(4401, "session expired");
    }
  }
}, 60 * 1000).unref();

// Heartbeat: every 30 s we send each browser a tiny "ping". Browsers answer with a "pong"
// by themselves. This does two things: proxies see traffic and do not close a quiet
// connection, and a connection that never answers (a closed laptop, a dead network) is
// cut, so it does not stay in the room forever.
setInterval(() => {
  for (const client of wss.clients) {
    if (client.isAlive === false) {
      client.terminate();
      continue;
    }
    client.isAlive = false;
    client.ping();
  }
}, 30 * 1000).unref();

wss.on("connection", async (socket) => {
  const docId = socket.docId;
  socket.isAlive = true; // see the heartbeat above
  socket.on("pong", () => {
    socket.isAlive = true;
  });
  socket.on("close", (code) => m.wsClosed.inc({ code: closeCodeLabel(code) }));

  if (shuttingDown) {
    socket.close(1013, "server is restarting, try again");
    return;
  }

  const userKey = String(socket.session.user.id);
  const openSockets = socketsOfUser.get(userKey) || 0;
  if (openSockets >= MAX_SOCKETS_PER_USER) {
    socket.close(4429, "too many open tabs");
    return;
  }
  socketsOfUser.set(userKey, openSockets + 1);
  socket.on("close", () => {
    const left = (socketsOfUser.get(userKey) || 1) - 1;
    if (left <= 0) {
      socketsOfUser.delete(userKey);
    } else {
      socketsOfUser.set(userKey, left);
    }
  });

  let room = rooms.get(docId);
  if (!room) {
    room = openRoom(docId);
    rooms.set(docId, room);
  }
  room.sockets.add(socket);
  socket.presenceKey = String(nextPresenceKey++); // an anonymous label for this one connection
  socket.cursor = undefined; // unknown until the page sends its first cursor position
  socket.announced = false; // becomes true once the snapshot (and the list of people) went out
  m.wsJoined.inc();
  log.info("ws_joined", { doc: docId, user: socket.session.user.id, role: socket.role, inRoom: room.sockets.size });

  // Listeners are attached right away (before any waiting), so no message is missed.
  socket.on("message", async (data) => {
    if (socket.readyState !== WebSocket.OPEN) {
      return; // already hanging up
    }
    // Messages are at most 1 KB (maxPayload), so parsing is cheap. We need the type to
    // know which rate limit applies: cursor moves and edits have separate budgets.
    let op = null;
    let parseFailed = false;
    try {
      op = JSON.parse(data.toString());
    } catch {
      parseFailed = true;
    }
    const isCursor = !parseFailed && op !== null && typeof op === "object" && op.type === "cursor";

    // Too many messages from this user? Hang up (we never silently drop edits: the browser
    // reconnects, syncs, and re-sends whatever the server is missing).
    const bucket = isCursor ? limits.presence : limits.edits;
    if (!bucket.consume(String(socket.session.user.id)).allowed) {
      log.warn("ws_rate_limited", { user: socket.session.user.id, doc: docId, kind: isCursor ? "cursor" : "edits" });
      socket.close(4429, "slow down");
      return;
    }
    try {
      await room.ready;
    } catch {
      return; // the document could not be loaded; this connection is being closed
    }
    if (rooms.get(docId) !== room || shuttingDown) {
      return; // ops that arrive now are not lost: the browser still has them and re-sends them later
    }

    if (parseFailed) {
      return strike(socket, "bad_json");
    }

    // Cursor move: allowed for every role (viewers may show where they are reading).
    // It never touches the document. Whose cursor it is comes from the session, not the message.
    if (isCursor) {
      if (!socket.announced) {
        return; // the snapshot has not even been sent yet; a real page waits for it
      }
      if (!(op.at === null || isValidId(op.at))) {
        return strike(socket, "bad_cursor");
      }
      socket.cursor = op.at;
      sendToOthers(room, socket, { type: "presence", ...presenceOf(socket) });
      return;
    }

    if (!isValidOp(op)) {
      return strike(socket, "bad_op");
    }
    // Viewers may read, never write. The server enforces this; the greyed-out text box is only politeness.
    if (socket.role === "viewer") {
      return strike(socket, "viewer_edit");
    }
    // A new letter's id must start with this user's own number (from the session),
    // so nobody can claim ids that belong to someone else.
    if (op.type === "insert" && !op.id[0].startsWith(`${socket.session.user.id}:`)) {
      return strike(socket, "foreign_id", { claimedOwner: op.id[0] });
    }
    if (op.type === "insert" && room.replica.doc.length >= MAX_LETTERS_PER_DOC) {
      log.warn("doc_full", { doc: docId, letters: room.replica.doc.length });
      return;
    }

    // Ops whose letter is missing wait; ops that become ready are returned too.
    const applied = receiveOp(room.replica, op);
    if (applied.length === 0) {
      return;
    }
    m.opsReceived.inc({}, applied.length);
    for (const appliedOp of applied) {
      saveInOrder(room, docId, appliedOp);
      const message = JSON.stringify(appliedOp);
      for (const other of room.sockets) {
        if (other !== socket && other.readyState === WebSocket.OPEN) {
          other.send(message);
        }
      }
    }
  });

  // Without this, one bad message (e.g. too big) would crash the whole server.
  socket.on("error", (error) => {
    log.warn("ws_error", { doc: docId, error });
  });

  socket.on("close", () => {
    room.sockets.delete(socket);
    if (socket.announced) {
      sendToOthers(room, socket, { type: "presence-left", key: socket.presenceKey });
    }
    if (room.sockets.size === 0 && rooms.get(docId) === room) {
      rooms.delete(docId);
      // One last snapshot, so the next time this document opens it loads fast.
      room.saveQueue = room.saveQueue
        .then(() => takeSnapshot(room, docId))
        .catch((error) => {
          log.error("snapshot_failed", { doc: docId, error });
        });
      // Remember the saves still being written, so the next room waits for them.
      const pending = room.saveQueue;
      flushing.set(docId, pending);
      pending.then(() => {
        if (flushing.get(docId) === pending) {
          flushing.delete(docId);
        }
      });
    }
    log.info("ws_left", { doc: docId, user: socket.session.user.id, inRoom: room.sockets.size });
  });

  try {
    await room.ready;
  } catch (error) {
    log.error("room_load_failed", { doc: docId, error });
    if (rooms.get(docId) === room) {
      rooms.delete(docId);
    }
    socket.close(1011, "could not load document");
    return;
  }

  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: "snapshot", doc: room.replica.doc, role: socket.role }));
    // Who is here already? (Only connections that finished joining.)
    const others = [...room.sockets].filter((other) => other !== socket && other.announced).map(presenceOf);
    socket.send(JSON.stringify({ type: "presence-list", people: others }));
    socket.announced = true;
    sendToOthers(room, socket, { type: "presence", ...presenceOf(socket) });
  }
});

// Stop cleanly: finish saving, take final snapshots, close the database, then exit.
async function shutdown(signal) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  log.info("shutdown_started", { signal, unsavedOps: unsavedOps() });

  // If something gets stuck, give up after 10 seconds instead of hanging forever.
  setTimeout(() => {
    log.error("shutdown_timeout", { unsavedOps: unsavedOps(), note: "these ops are lost" });
    process.exit(1);
  }, 10000).unref();

  wss.close();
  httpServer.close();
  for (const client of wss.clients) {
    client.close(1001, "server shutting down");
  }

  // Final snapshot for every open document, queued behind its pending saves.
  for (const [docId, room] of rooms) {
    room.saveQueue = room.saveQueue
      .then(() => takeSnapshot(room, docId))
      .catch((error) => {
        log.error("snapshot_failed", { doc: docId, error });
      });
  }

  const unfinished = [
    ...[...rooms.values()].map((room) => room.saveQueue),
    ...flushing.values(),
  ];
  await Promise.all(unfinished);

  await closeDatabase();
  log.info("shutdown_complete");
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

// A bug that nothing caught: say so (with the stack), then exit non-zero so the hosting
// platform restarts us. Carrying on after an unknown error could hide corrupted state.
process.on("uncaughtException", (error) => {
  log.fatal("uncaught_exception", { error, stack: error.stack });
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  log.fatal("unhandled_rejection", {
    error: reason instanceof Error ? reason : String(reason),
    stack: reason instanceof Error ? reason.stack : undefined,
  });
  process.exit(1);
});

// ---------- numbers for /metrics that are read at the moment someone asks ----------
gauge("collab_open_rooms", "Documents currently open", () => rooms.size);
gauge("collab_open_sockets", "WebSocket connections open right now", () => wss.clients.size);
gauge("collab_unsaved_ops", "Ops accepted but not yet in the database (lost if the server crashes now)", unsavedOps);
gauge("collab_letters", "Letters in open documents, including deleted ones", () => {
  let total = 0;
  for (const room of rooms.values()) total += room.replica.doc.length;
  return total;
});
gauge("collab_tombstones", "Deleted letters kept in open documents", () => {
  let total = 0;
  for (const room of rooms.values()) {
    for (const letter of room.replica.doc) if (letter.deleted) total++;
  }
  return total;
});
gauge("collab_db_pool_connections", "Database connections by state", () => {
  const stats = poolStats();
  return Object.entries(stats).map(([state, value]) => ({ labels: { state }, value }));
});
gauge(
  "collab_rate_limit_refused_total",
  "Actions refused by each rate limiter since the server started",
  () => limiterStats().map(({ name, refused }) => ({ labels: { limiter: name }, value: refused })),
  "counter"
);

httpServer.listen(PORT, () => {
  log.info("server_started", { port: PORT, metrics: metricsAreEnabled, logFormat: process.env.LOG_FORMAT || (process.env.NODE_ENV === "production" ? "json" : "pretty") });
  cleanUpSessions();
  // Once a minute: say if the rate limiters refused anything.
  setInterval(() => {
    const counts = takeBlockedCounts();
    if (Object.keys(counts).length > 0) {
      log.warn("rate_limit_refusals", { lastMinute: counts });
    }
  }, 60 * 1000).unref();
  // unref: this timer alone never keeps the process alive
  setInterval(cleanUpSessions, 60 * 60 * 1000).unref();
});