import pg from "pg";

if (!process.env.DATABASE_URL) {
  console.log("DATABASE_URL is not set. Start the server with: npm start");
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

// An idle connection can fail (for example if the database restarts).
// Without this handler, that error would crash the whole server.
pool.on("error", (error) => {
  console.log(`database connection error: ${error.message}`);
});

// Errors that are worth trying again (the database is restarting, the network blipped).
function isTemporary(error) {
  const code = String(error.code || "");
  return (
    ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE"].includes(code) ||
    code.startsWith("08") || // connection problems
    code.startsWith("57P") || // database shutting down or restarting
    code.startsWith("53") || // out of resources
    /Connection terminated|timeout/i.test(error.message)
  );
}

// Run a database action; on a temporary error wait a bit and try again.
// If the first try actually worked but its answer got lost, the retry writes a
// duplicate row. That is harmless: replaying a duplicate op changes nothing.
const RETRY_DELAYS_MS = [250, 500, 1000, 2000];

async function withRetry(action) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await action();
    } catch (error) {
      if (!isTemporary(error) || attempt >= RETRY_DELAYS_MS.length) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
    }
  }
}

// Returns the new row's id: the op's place in the log.
export async function saveOp(docId, op) {
  const result = await withRetry(() =>
    pool.query(
      "INSERT INTO ops (doc_id, op) VALUES ($1, $2) RETURNING id",
      [docId, JSON.stringify(op)]
    )
  );
  return result.rows[0].id;
}

// All ops of a document after a given log position, oldest first.
export async function loadOps(docId, afterId = "0") {
  const result = await pool.query(
    "SELECT id, op FROM ops WHERE doc_id = $1 AND id > $2 ORDER BY id",
    [docId, afterId]
  );
  return result.rows;
}

// The latest snapshot of a document, or null if it has none yet.
export async function loadSnapshot(docId) {
  const result = await pool.query(
    "SELECT up_to_op_id, doc FROM snapshots WHERE doc_id = $1",
    [docId]
  );
  return result.rows[0] || null;
}

// Keep only the newest snapshot per document (never go backwards).
export async function saveSnapshot(docId, upToOpId, doc) {
  await withRetry(() =>
    pool.query(
      `INSERT INTO snapshots (doc_id, up_to_op_id, doc)
       VALUES ($1, $2, $3)
       ON CONFLICT (doc_id) DO UPDATE
         SET up_to_op_id = EXCLUDED.up_to_op_id, doc = EXCLUDED.doc, created_at = now()
         WHERE snapshots.up_to_op_id < EXCLUDED.up_to_op_id`,
      [docId, upToOpId, JSON.stringify(doc)]
    )
  );
}

// Close all database connections (used when the server shuts down).
export async function closeDatabase() {
  await pool.end();
}

// ---------- users and sessions ----------

// Returns the new user, or throws an error with code "23505" if the email is taken.
export async function createUser(email, name, passwordHash) {
  const result = await pool.query(
    "INSERT INTO users (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id, email, name",
    [email, name, passwordHash]
  );
  return result.rows[0];
}

export async function findUserByEmail(email) {
  const result = await pool.query(
    "SELECT id, email, name, password_hash FROM users WHERE email = $1",
    [email]
  );
  return result.rows[0] || null;
}

export async function createSession(tokenHash, userId, expiresAt) {
  await pool.query(
    "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)",
    [tokenHash, userId, expiresAt]
  );
}

// The user a session token belongs to (and when it expires), or null if unknown or expired.
export async function findUserBySession(tokenHash) {
  const result = await pool.query(
    `SELECT u.id, u.email, u.name, s.expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [tokenHash]
  );
  return result.rows[0] || null;
}

// Log out: remove one session.
export async function deleteSession(tokenHash) {
  await pool.query("DELETE FROM sessions WHERE token_hash = $1", [tokenHash]);
}

// Log out everywhere: remove every session of one user. Returns how many were removed.
export async function deleteAllSessionsOfUser(userId) {
  const result = await pool.query("DELETE FROM sessions WHERE user_id = $1", [userId]);
  return result.rowCount;
}

// Housekeeping: remove sessions that have already expired. Returns how many.
export async function deleteExpiredSessions() {
  const result = await pool.query("DELETE FROM sessions WHERE expires_at < now()");
  return result.rowCount;
}

// ---------- documents ----------

// Creates a document owned by ownerId. Returns it, or null if the owner already has
// `maxDocuments` of them (checked in the same statement as the insert).
export async function createDocument(id, ownerId, title, maxDocuments) {
  const result = await pool.query(
    `INSERT INTO documents (id, owner_id, title)
     SELECT $1, $2, $3
      WHERE (SELECT count(*) FROM documents WHERE owner_id = $2) < $4
     RETURNING id, title, created_at`,
    [id, ownerId, title, maxDocuments]
  );
  return result.rows[0] || null;
}

// The documents this user owns, newest first.
export async function listDocumentsOf(ownerId) {
  const result = await pool.query(
    "SELECT id, title, created_at FROM documents WHERE owner_id = $1 ORDER BY created_at DESC",
    [ownerId]
  );
  return result.rows;
}

// What may this user do with this document? Returns { id, title, role } or null.
// Right now only the owner has access; sharing (Step 6) will extend this one function.
export async function getDocumentAccess(docId, userId) {
  const result = await pool.query(
    "SELECT id, title FROM documents WHERE id = $1 AND owner_id = $2",
    [docId, userId]
  );
  const row = result.rows[0];
  return row ? { id: row.id, title: row.title, role: "owner" } : null;
}