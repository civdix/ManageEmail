import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { PrismaClient } from "@prisma/client";

const jobEnvPath = path.resolve(process.cwd(), ".env.job");
if (fs.existsSync(jobEnvPath)) {
  const parsed = dotenv.parse(fs.readFileSync(jobEnvPath, "utf8"));
  if (parsed.DATABASE_URL && !process.env.DATABASE_URL) {
    process.env.DATABASE_URL = parsed.DATABASE_URL;
  }
}

const prisma = new PrismaClient();

async function main() {
  await prisma.systemSetting.upsert({
    where: { key: "global_kill_switch" },
    update: {},
    create: { key: "global_kill_switch", value: "false" },
  });
  console.log("Seeded system_settings (global_kill_switch=false)");
}

main()
  .catch((err) => {
    console.error("Seed failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
