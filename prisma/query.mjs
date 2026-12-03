import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import dotenv from "dotenv";
import { PrismaClient } from "@prisma/client";

const jobEnvPath = path.resolve(process.cwd(), ".env.job");
if (fs.existsSync(jobEnvPath)) {
  const parsed = dotenv.parse(fs.readFileSync(jobEnvPath, "utf8"));
  if (parsed.DATABASE_URL) {
    process.env.DATABASE_URL = parsed.DATABASE_URL;
  }
}

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set in .env.job or environment.");
  process.exit(1);
}

const prisma = new PrismaClient();

function normalizeRow(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (typeof v === "bigint") out[k] = Number(v);
    else if (v instanceof Date) out[k] = v.toISOString();
    else if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
      out[k] = `<Buffer ${v.length} bytes>`;
    } else {
      out[k] = v;
    }
  }
  return out;
}

async function runSql(rawSql) {
  const trimmed = rawSql.trim().replace(/;+\s*$/, "");
  if (!trimmed) return;

  if (trimmed === ".tables") {
    return runSql(
      "SELECT tablename AS table_name FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
    );
  }

  const startsLikeQuery = /^(select|with|show|explain|values)\b/i.test(trimmed);
  if (startsLikeQuery || /\breturning\b/i.test(trimmed)) {
    const rows = await prisma.$queryRawUnsafe(trimmed);
    if (!Array.isArray(rows) || rows.length === 0) {
      console.log("(0 rows)");
      return;
    }
    console.table(rows.map(normalizeRow));
    console.log(`(${rows.length} row${rows.length === 1 ? "" : "s"})`);
    return;
  }

  const affected = await prisma.$executeRawUnsafe(trimmed);
  console.log(`OK (${affected} row${affected === 1 ? "" : "s"} affected)`);
}

async function main() {
  const cliSql = process.argv.slice(2).join(" ").trim();
  if (cliSql) {
    await runSql(cliSql);
    return;
  }

  console.log("Connected using .env.job DATABASE_URL.");
  console.log(
    "Type a SQL query (e.g. SELECT COUNT(*) FROM contacts;), '.tables', or 'exit'.\n",
  );
  const rl = readline.createInterface({ input, output });
  try {
    let buffer = "";
    while (true) {
      const promptLabel = buffer ? "...> " : "sql> ";
      const line = await rl.question(promptLabel);
      const t = line.trim();
      if (!buffer && (t.toLowerCase() === "exit" || t.toLowerCase() === "quit" || t === "\\q")) {
        break;
      }
      if (!buffer && (t === ".tables" || t === "\\dt")) {
        try {
          await runSql(".tables");
        } catch (err) {
          console.error("Query error:", err.message);
        }
        continue;
      }
      buffer += (buffer ? "\n" : "") + line;
      if (t.endsWith(";")) {
        const sql = buffer;
        buffer = "";
        try {
          await runSql(sql);
        } catch (err) {
          console.error("Query error:", err.message);
        }
      }
    }
  } finally {
    rl.close();
  }
}

main()
  .catch((err) => {
    console.error("Fatal error:", err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
