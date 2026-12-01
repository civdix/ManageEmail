import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import dotenv from "dotenv";

const jobEnvPath = path.resolve(process.cwd(), ".env.job");
const env = { ...process.env };
if (fs.existsSync(jobEnvPath)) {
  const parsed = dotenv.parse(fs.readFileSync(jobEnvPath, "utf8"));
  if (parsed.DATABASE_URL) {
    env.DATABASE_URL = parsed.DATABASE_URL;
  }
}

const args = process.argv.slice(2);
const result = spawnSync("npx", ["prisma", ...args], {
  stdio: "inherit",
  shell: true,
  env,
});
process.exit(result.status ?? 1);
