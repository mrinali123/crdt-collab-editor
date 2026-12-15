import pg from "pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

try {
  const result = await pool.query("SELECT now() AS time");
  console.log("connected! database time is", result.rows[0].time);
} catch (error) {
  console.log("could not connect:", error.code, error.message);
  if (error.errors) {
    for (const e of error.errors) {
      console.log(" -", e.code, e.address, e.port);
    }
  }
}