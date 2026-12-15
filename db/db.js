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

export async function ensureDocument(docId) {
  await pool.query(
    "INSERT INTO documents (id) VALUES ($1) ON CONFLICT DO NOTHING",
    [docId]
  );
}

// Returns the new row's id: the op's place in the log.
export async function saveOp(docId, op) {
  const result = await pool.query(
    "INSERT INTO ops (doc_id, op) VALUES ($1, $2) RETURNING id",
    [docId, JSON.stringify(op)]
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
  await pool.query(
    `INSERT INTO snapshots (doc_id, up_to_op_id, doc)
     VALUES ($1, $2, $3)
     ON CONFLICT (doc_id) DO UPDATE
       SET up_to_op_id = EXCLUDED.up_to_op_id, doc = EXCLUDED.doc, created_at = now()
       WHERE snapshots.up_to_op_id < EXCLUDED.up_to_op_id`,
    [docId, upToOpId, JSON.stringify(doc)]
  );
}