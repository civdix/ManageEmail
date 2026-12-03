import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { PrismaClient } from "@prisma/client";

const BATCH_SIZE = 1000;

function loadUrls() {
  const jobEnvPath = path.resolve(process.cwd(), ".env.job");
  const fileVars = fs.existsSync(jobEnvPath)
    ? dotenv.parse(fs.readFileSync(jobEnvPath, "utf8"))
    : {};

  const sourceUrl =
    process.env.SOURCE_DATABASE_URL ||
    fileVars.SOURCE_DATABASE_URL ||
    process.env.DATABASE_URL_old ||
    fileVars.DATABASE_URL_old ||
    "";
  const targetUrl =
    process.env.TARGET_DATABASE_URL ||
    fileVars.TARGET_DATABASE_URL ||
    process.env.DATABASE_URL ||
    fileVars.DATABASE_URL ||
    "";

  if (!sourceUrl) {
    throw new Error(
      "Missing source URL: set SOURCE_DATABASE_URL or DATABASE_URL_old in .env.job or env.",
    );
  }
  if (!targetUrl) {
    throw new Error(
      "Missing target URL: set TARGET_DATABASE_URL or DATABASE_URL in .env.job or env.",
    );
  }
  if (sourceUrl === targetUrl) {
    throw new Error("Source and target database URLs must be different.");
  }
  return { sourceUrl, targetUrl };
}

async function copySerialTable({
  name,
  sourceModel,
  targetModel,
  transform = (row) => row,
}) {
  let lastId = 0;
  let total = 0;
  while (true) {
    const batch = await sourceModel.findMany({
      where: { id: { gt: lastId } },
      orderBy: { id: "asc" },
      take: BATCH_SIZE,
    });
    if (batch.length === 0) break;
    lastId = batch[batch.length - 1].id;
    const rows = batch.map(transform);
    await targetModel.createMany({
      data: rows,
      skipDuplicates: true,
    });
    total += rows.length;
    if (total % 5000 === 0 || batch.length < BATCH_SIZE) {
      console.log(`  ${name}: copied ${total} row(s)...`);
    }
  }
  if (total === 0) {
    console.log(`  ${name}: 0 rows`);
  }
  return total;
}

async function resetSequences(target) {
  const tables = [
    "contacts",
    "email_accounts",
    "campaigns",
    "campaign_accounts",
    "campaign_contacts",
    "email_messages",
    "email_events",
    "blocked_contacts",
    "system_logs",
  ];
  for (const table of tables) {
    await target.$executeRawUnsafe(
      `SELECT setval(
        pg_get_serial_sequence('${table}', 'id'),
        COALESCE((SELECT MAX(id) FROM "${table}"), 1),
        (SELECT COUNT(*) > 0 FROM "${table}")
      );`,
    );
  }
}

async function main() {
  const { sourceUrl, targetUrl } = loadUrls();
  const source = new PrismaClient({ datasources: { db: { url: sourceUrl } } });
  const target = new PrismaClient({ datasources: { db: { url: targetUrl } } });

  try {
    console.log("Testing source and target connections...");
    await source.$queryRawUnsafe("SELECT 1");
    await target.$queryRawUnsafe("SELECT 1");

    console.log("Copying tables in foreign-key order...");
    await copySerialTable({
      name: "contacts",
      sourceModel: source.contact,
      targetModel: target.contact,
      transform: (r) => ({ ...r, customFields: r.customFields ?? {} }),
    });
    await copySerialTable({
      name: "email_accounts",
      sourceModel: source.emailAccount,
      targetModel: target.emailAccount,
    });
    await copySerialTable({
      name: "campaigns",
      sourceModel: source.campaign,
      targetModel: target.campaign,
      transform: (r) => ({
        ...r,
        attachmentData: r.attachmentData
          ? Uint8Array.from(r.attachmentData)
          : null,
      }),
    });
    await copySerialTable({
      name: "campaign_accounts",
      sourceModel: source.campaignAccount,
      targetModel: target.campaignAccount,
    });
    await copySerialTable({
      name: "campaign_contacts",
      sourceModel: source.campaignContact,
      targetModel: target.campaignContact,
    });
    await copySerialTable({
      name: "email_messages",
      sourceModel: source.emailMessage,
      targetModel: target.emailMessage,
    });
    await copySerialTable({
      name: "email_events",
      sourceModel: source.emailEvent,
      targetModel: target.emailEvent,
      transform: (r) => ({ ...r, details: r.details ?? {} }),
    });
    await copySerialTable({
      name: "blocked_contacts",
      sourceModel: source.blockedContact,
      targetModel: target.blockedContact,
    });

    const settings = await source.systemSetting.findMany();
    if (settings.length > 0) {
      await target.systemSetting.createMany({
        data: settings,
        skipDuplicates: true,
      });
    }
    console.log(`  system_settings: copied ${settings.length} row(s)`);

    await copySerialTable({
      name: "system_logs",
      sourceModel: source.systemLog,
      targetModel: target.systemLog,
      transform: (r) => ({ ...r, context: r.context ?? {} }),
    });

    console.log("Resetting PostgreSQL serial sequences on target...");
    await resetSequences(target);
    console.log("Migration complete!");
  } finally {
    await source.$disconnect();
    await target.$disconnect();
  }
}

main().catch((err) => {
  console.error("Copy failed:", err.message);
  process.exit(1);
});
