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

export async function saveOp(docId, op) {
  await pool.query(
    "INSERT INTO ops (doc_id, op) VALUES ($1, $2)",
    [docId, JSON.stringify(op)]
  );
}
export async function loadOps(docId) {
  const result = await pool.query(
    "SELECT op FROM ops WHERE doc_id = $1 ORDER BY id",
    [docId]
  );
  return result.rows.map((row) => row.op);
}