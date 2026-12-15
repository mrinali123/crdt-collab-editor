import { readFile } from "node:fs/promises";
import pg from "pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

try {
  const sql = await readFile(new URL("./schema.sql", import.meta.url), "utf8");
  await pool.query(sql);
  console.log("tables are ready");
} catch (error) {
  console.log("setup failed:", error.code, error.message);
} finally {
  await pool.end();
}