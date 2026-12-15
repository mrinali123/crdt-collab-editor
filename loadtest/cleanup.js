// Removes everything the load test created: accounts named loadtest-*@example.com,
// their documents, ops, snapshots and sharing rows.
//
//   node --env-file=.env loadtest/cleanup.js          (only shows what WOULD be deleted)
//   node --env-file=.env loadtest/cleanup.js --yes    (really deletes it)
//
// It only touches users whose email matches loadtest-<something>@example.com AND whose
// name starts with "LT ". Nobody else's data is selected.

import pg from "pg";

if (!process.env.DATABASE_URL) {
  console.log("DATABASE_URL is not set. Start with: node --env-file=.env loadtest/cleanup.js");
  process.exit(1);
}

const really = process.argv.includes("--yes");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1 });

// Show WHICH database this is (host only, never the password).
try {
  console.log(`database host: ${new URL(process.env.DATABASE_URL).host}`);
} catch {
  console.log("database host: (could not read it from DATABASE_URL)");
}

async function main() {
  const users = await pool.query(
    "SELECT id FROM users WHERE email LIKE 'loadtest-%@example.com' AND name LIKE 'LT %'"
  );
  const ids = users.rows.map((row) => row.id);
  if (ids.length === 0) {
    console.log("nothing to clean up.");
    return;
  }
  const docs = await pool.query("SELECT id FROM documents WHERE owner_id = ANY($1)", [ids]);
  const docIds = docs.rows.map((row) => row.id);
  const ops = await pool.query("SELECT count(*) AS n FROM ops WHERE doc_id = ANY($1)", [docIds]);
  console.log(`found ${ids.length} test accounts, ${docIds.length} documents, ${ops.rows[0].n} ops`);

  if (!really) {
    console.log("dry run: nothing deleted. Add --yes to delete.");
    return;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM ops WHERE doc_id = ANY($1)", [docIds]);
    await client.query("DELETE FROM snapshots WHERE doc_id = ANY($1)", [docIds]);
    await client.query("DELETE FROM document_members WHERE doc_id = ANY($1)", [docIds]);
    await client.query("DELETE FROM documents WHERE owner_id = ANY($1)", [ids]);
    await client.query("DELETE FROM users WHERE id = ANY($1)", [ids]); // sessions go with them
    await client.query("COMMIT");
    console.log("deleted.");
  } catch (error) {
    await client.query("ROLLBACK");
    console.log(`failed, nothing deleted: ${error.message}`);
  } finally {
    client.release();
  }
}

try {
  await main();
} finally {
  await pool.end();
}