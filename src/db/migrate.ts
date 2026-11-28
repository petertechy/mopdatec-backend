import fs from "fs";
import path from "path";
import { pool } from "./pool";

// Applied in this order on every deploy. Every file must be idempotent.
// awards.sql is the awards module's schema (src/modules/awards), kept
// separate from the WiFi/hotspot tables in schema.sql.
const SCHEMA_FILES = ["schema.sql", "awards.sql"];

export async function run() {
  for (const file of SCHEMA_FILES) {
    const schemaPath = path.resolve(__dirname, "../../database", file);
    const sql = fs.readFileSync(schemaPath, "utf8");
    console.log(`[migrate] applying database/${file} ...`);
    await pool.query(sql);
  }
  console.log("[migrate] done.");
  await pool.end();
}

if (require.main === module) {
  run().catch((err) => {
    console.error("[migrate] failed:", err);
    process.exit(1);
  });
}
