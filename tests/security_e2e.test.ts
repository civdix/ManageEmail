import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../server.js";
import { loadJobConfig } from "../src/config/jobEnv.js";
import { createInMemoryRepositories } from "../src/repositories/inMemoryRepository.js";
import { decryptSecret, encryptSecret } from "../src/utils/crypto.js";

describe("Security, .env.job Isolation & Supertest E2E Dry Run", () => {
  it("isolates .env.job from .env EMAIL_ACCOUNTS", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mailplot-env-"));
    fs.writeFileSync(
      path.join(tmpDir, ".env"),
      'EMAIL_ACCOUNTS=\'[["imap@gmail.com","app-pass","gmail"]]\'\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, ".env.job"),
      "DRY_RUN=true\nAPP_AUTH_PASSWORD=secret-pass\nGOOGLE_CLIENT_ID=g-id\n",
    );

    const cfg = loadJobConfig({ cwd: tmpDir });
    expect(cfg.jobEnvExists).toBe(true);
    expect(cfg.dryRun).toBe(true);
    expect(cfg.appAuthPassword).toBe("secret-pass");
    expect(cfg.gmailClientId).toBe("g-id");
    expect("EMAIL_ACCOUNTS" in cfg).toBe(false);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("encrypts and decrypts OAuth credentials with AES-256-GCM", () => {
    const key =
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const secret = { access_token: "acc-123", refresh_token: "ref-456" };
    const encrypted = encryptSecret(secret, key);
    expect(encrypted.includes("ref-456")).toBe(false);
    expect(decryptSecret(encrypted, key)).toEqual(secret);
  });

  it("runs complete Supertest E2E DRY_RUN workflow with auth, Helmet, CSRF, Zod validation, and kill switch", async () => {
    const prevEmailAccounts = process.env.EMAIL_ACCOUNTS;
    process.env.EMAIL_ACCOUNTS = JSON.stringify([
      ["inbox-only@gmail.com", "unused-app-pass", "gmail"],
    ]);

    const repos = createInMemoryRepositories();
    const jobConfig = loadJobConfig({
      overrides: {
        NODE_ENV: "test",
        DRY_RUN: "true",
        APP_AUTH_PASSWORD: "test-dashboard-password",
        TOKEN_ENCRYPTION_KEY:
          "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
        DEFAULT_TIMEZONE: "Asia/Kolkata",
      },
    });

    const { app, services } = await createApp({
      jobConfig,
      repos,
      allowMissingImapAccounts: true,
      quietLogs: true,
    });

    try {
      // 1. Helmet headers + auth enforcement
      const unauth = await request(app).get("/api/campaigns");
      expect(unauth.status).toBe(401);
      expect(unauth.headers["x-content-type-options"]).toBe("nosniff");

      // 2. Login via bcrypt/timingSafeEqual -> signed HttpOnly cookie
      const loginRes = await request(app)
        .post("/api/auth/login")
        .send({ password: "test-dashboard-password" });
      expect(loginRes.status).toBe(200);
      const cookie = loginRes.headers["set-cookie"][0].split(";")[0];

      // 3. CSRF blocks mismatched Origin
      const csrfRes = await request(app)
        .post("/api/campaigns")
        .set("Cookie", cookie)
        .set("Origin", "https://evil.example.com")
        .send({ name: "X" });
      expect(csrfRes.status).toBe(403);

      // 4. Zod rejects invalid campaign payload
      const badCamp = await request(app)
        .post("/api/campaigns")
        .set("Cookie", cookie)
        .send({ name: "" });
      expect(badCamp.status).toBe(400);
      expect(badCamp.body.code).toBe("VALIDATION_ERROR");

      // 5. Email accounts list does NOT include .env EMAIL_ACCOUNTS
      const accList = await request(app)
        .get("/api/email-accounts")
        .set("Cookie", cookie);
      expect(accList.status).toBe(200);
      expect(accList.body.accounts).toEqual([]);

      const acc = await services.accountService.upsertOAuthAccount({
        email: "outreach-job@gmail.com",
        tokens: {
          access_token: "secret-access",
          refresh_token: "secret-refresh",
          expiry_date: Date.now() + 3600_000,
        },
      });
      const accListAfter = await request(app)
        .get("/api/email-accounts")
        .set("Cookie", cookie);
      expect(JSON.stringify(accListAfter.body)).not.toContain("secret-refresh");

      // 6. Import CSV via /api/contacts/import
      const csvText =
        "name,email,company,role,job_url\nRahul,rahul@tech.com,TechCorp,SDE,https://tech.com/j1\n";
      const importRes = await request(app)
        .post("/api/contacts/import")
        .set("Cookie", cookie)
        .send({ csvText });
      expect(importRes.status).toBe(200);
      expect(importRes.body.result.inserted).toBe(1);
      const contactId = importRes.body.result.importedContactIds[0];

      // 7. Create campaign, PATCH, preview, schedule, and run DRY_RUN sendWorker
      const campRes = await request(app)
        .post("/api/campaigns")
        .set("Cookie", cookie)
        .send({
          name: "E2E Dry Run Campaign",
          subject_template: "Referral for {{role}} at {{company}}",
          body_template: "Hi {{name}}, link: {{job_url}}",
          timezone: "UTC",
          start_time: "00:00",
          end_time: "23:59",
          days_of_week: [0, 1, 2, 3, 4, 5, 6],
          min_interval_seconds: 0,
          max_interval_seconds: 0,
          account_ids: [acc.id],
          contact_ids: [contactId],
        });
      expect(campRes.status).toBe(201);
      const campId = campRes.body.campaign.id;

      const patchRes = await request(app)
        .patch(`/api/campaigns/${campId}`)
        .set("Cookie", cookie)
        .send({ description: "Updated via PATCH" });
      expect(patchRes.status).toBe(200);
      expect(patchRes.body.campaign.description).toBe("Updated via PATCH");

      const startRes = await request(app)
        .post(`/api/campaigns/${campId}/start`)
        .set("Cookie", cookie)
        .send({ scheduleOnly: true });
      expect(startRes.status).toBe(200);

      await repos.campaigns.setStatus(campId, "RUNNING");
      const wStats = await services.sendWorker.processDueJobs({
        now: new Date(Date.now() + 60_000),
      });
      expect(wStats.sent).toBe(1);
      expect(wStats.dryRun).toBe(true);

      const messagesRes = await request(app)
        .get(`/api/campaigns/${campId}/messages`)
        .set("Cookie", cookie);
      expect(messagesRes.status).toBe(200);
      expect(messagesRes.body.messages[0].isDryRun).toBe(true);

      const msgId = messagesRes.body.messages[0].id;
      const msgThread = await request(app)
        .get(`/api/email-messages/${msgId}/thread`)
        .set("Cookie", cookie);
      expect(msgThread.status).toBe(200);
      expect(msgThread.body.thread.dryRun).toBe(true);

      const analyticsRes = await request(app)
        .get(`/api/campaigns/${campId}/analytics`)
        .set("Cookie", cookie);
      expect(analyticsRes.status).toBe(200);
      expect(analyticsRes.body.analytics.sent).toBe(1);

      // 8. Immediate send sends only selected unsent contacts and skips already-sent
      const extraCsv =
        "name,email,company,role,job_url\n" +
        "Extra One,extra1@tech.com,TechCorp,SDE,https://tech.com/j2\n" +
        "Extra Two,extra2@tech.com,TechCorp,SDE,https://tech.com/j3\n";
      const extraImport = await request(app)
        .post("/api/contacts/import")
        .set("Cookie", cookie)
        .send({ csvText: extraCsv });
      const [extra1Id, extra2Id] = extraImport.body.result.importedContactIds;

      await request(app)
        .post(`/api/campaigns/${campId}/contacts`)
        .set("Cookie", cookie)
        .send({ contact_ids: [extra1Id, extra2Id] });

      const immSelected = await request(app)
        .post(`/api/campaigns/${campId}/immediate-send?wait=true&delayMs=10`)
        .set("Cookie", cookie)
        .send({ contact_ids: [contactId, extra1Id] });
      expect(immSelected.status).toBe(200);
      expect(immSelected.body.queuedCount).toBe(1);
      expect(immSelected.body.sent).toBe(1);

      const immRemaining = await request(app)
        .post(`/api/campaigns/${campId}/immediate-send?wait=true&delayMs=10`)
        .set("Cookie", cookie)
        .send({});
      expect(immRemaining.status).toBe(200);
      expect(immRemaining.body.sent).toBe(1);

      const afterImmAnalytics = await request(app)
        .get(`/api/campaigns/${campId}/analytics`)
        .set("Cookie", cookie);
      expect(afterImmAnalytics.body.analytics.sent).toBe(3);

      // 9. Global kill switch blocks immediate send too
      const killRes = await request(app)
        .post("/api/system/kill-switch")
        .set("Cookie", cookie)
        .send({ active: true });
      expect(killRes.status).toBe(200);
      expect(killRes.body.killSwitchActive).toBe(true);

      const blockedImm = await request(app)
        .post(`/api/campaigns/${campId}/immediate-send`)
        .set("Cookie", cookie)
        .send({});
      expect(blockedImm.status).toBe(400);

      // 10. Multipart FormData CSV upload > 2 MB succeeds via streaming temp file
      const rowSample = "User Name,user@example.com,BigCompany,Backend Engineer,https://example.com/jobs/12345,https://linkedin.com/in/example\n";
      const repeatCount = Math.ceil((2.3 * 1024 * 1024) / rowSample.length);
      const bigCsvBuf = Buffer.from(
        "name,email,company,role,job_url,linkedin_url\n" +
          Array.from({ length: repeatCount }, (_, idx) =>
            `User ${idx},user${idx}@example.com,BigCompany,Backend Engineer,https://example.com/jobs/${idx},https://linkedin.com/in/user${idx}\n`,
          ).join(""),
        "utf8",
      );
      expect(bigCsvBuf.length).toBeGreaterThan(2 * 1024 * 1024);

      const bigPreview = await request(app)
        .post("/api/contacts/import/preview")
        .set("Cookie", cookie)
        .attach("file", bigCsvBuf, {
          filename: "large-contacts.csv",
          contentType: "text/csv",
        });
      expect(bigPreview.status).toBe(200);
      expect(bigPreview.body.preview.summary.totalRows).toBe(repeatCount);
      expect(bigPreview.body.preview.summary.validRows).toBe(repeatCount);

      const errReportRes = await request(app)
        .post("/api/contacts/import/error-report")
        .set("Cookie", cookie)
        .attach("file", Buffer.from("name,email\nBad,not-an-email\n", "utf8"), {
          filename: "errors.csv",
          contentType: "text/csv",
        });
      expect(errReportRes.status).toBe(200);
      expect(errReportRes.text).toContain("not-an-email");

      // 11. Oversized JSON payload returns 413 PAYLOAD_TOO_LARGE cleanly
      const hugeJson = await request(app)
        .post("/api/contacts/import/preview")
        .set("Cookie", cookie)
        .send({ csvText: "a".repeat(2.2 * 1024 * 1024) });
      expect(hugeJson.status).toBe(413);
      expect(hugeJson.body.code).toBe("PAYLOAD_TOO_LARGE");

      // 12. PDF resume upload, download, validation, and delete
      const badPdf = await request(app)
        .post(`/api/campaigns/${campId}/attachment`)
        .set("Cookie", cookie)
        .attach("file", Buffer.from("not a pdf", "utf8"), {
          filename: "notes.txt",
          contentType: "text/plain",
        });
      expect(badPdf.status).toBe(400);

      const samplePdf = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "utf8");
      const upPdf = await request(app)
        .post(`/api/campaigns/${campId}/attachment`)
        .set("Cookie", cookie)
        .attach("file", samplePdf, {
          filename: "My_Resume.pdf",
          contentType: "application/pdf",
        });
      expect(upPdf.status).toBe(200);
      expect(upPdf.body.campaign.attachment_name).toBe("My_Resume.pdf");
      expect(upPdf.body.campaign.attachment_size).toBe(samplePdf.length);

      const dlPdf = await request(app)
        .get(`/api/campaigns/${campId}/attachment`)
        .set("Cookie", cookie);
      expect(dlPdf.status).toBe(200);
      expect(dlPdf.headers["content-type"]).toContain("application/pdf");

      const delPdf = await request(app)
        .delete(`/api/campaigns/${campId}/attachment`)
        .set("Cookie", cookie);
      expect(delPdf.status).toBe(200);
      expect(delPdf.body.campaign.attachment_name).toBeNull();

      // 13. Global campaign blocklist API (add, list, remove)
      const blockRes = await request(app)
        .post("/api/blocklist")
        .set("Cookie", cookie)
        .send({ email: "NeverEmail+tag@Example.COM", reason: "Requested opt-out" });
      expect(blockRes.status).toBe(201);
      expect(blockRes.body.blocked.email).toBe("neveremail@example.com");

      const listBlockRes = await request(app)
        .get("/api/blocklist")
        .set("Cookie", cookie);
      expect(listBlockRes.status).toBe(200);
      expect(listBlockRes.body.blocked.length).toBeGreaterThanOrEqual(1);

      const unblockRes = await request(app)
        .delete(`/api/blocklist/${blockRes.body.blocked.id}`)
        .set("Cookie", cookie);
      expect(unblockRes.status).toBe(200);
      expect(unblockRes.body.removed).toBe(true);

      // 14. Total contacts count and domain-wise filtering
      const acmeContactRes = await request(app)
        .post("/api/contacts")
        .set("Cookie", cookie)
        .send({
          name: "Priya",
          email: "priya@acme.io",
          company: "Acme",
          role: "SWE",
        });
      expect(acmeContactRes.status).toBe(201);

      const allContactsRes = await request(app)
        .get("/api/contacts")
        .set("Cookie", cookie);
      expect(allContactsRes.status).toBe(200);
      expect(allContactsRes.body.totalContacts).toBe(4);
      expect(allContactsRes.body.domains).toEqual([
        { domain: "tech.com", count: 3 },
        { domain: "acme.io", count: 1 },
      ]);

      const acmeOnlyRes = await request(app)
        .get("/api/contacts?domain=@acme.io")
        .set("Cookie", cookie);
      expect(acmeOnlyRes.status).toBe(200);
      expect(acmeOnlyRes.body.totalContacts).toBe(4);
      expect(acmeOnlyRes.body.filteredContacts).toBe(1);
      expect(acmeOnlyRes.body.contacts).toHaveLength(1);
      expect(acmeOnlyRes.body.contacts[0].email).toBe("priya@acme.io");

      const uniqueTechRes = await request(app)
        .get("/api/contacts/unique?domain=tech.com")
        .set("Cookie", cookie);
      expect(uniqueTechRes.status).toBe(200);
      expect(uniqueTechRes.body.totalContacts).toBe(4);
      expect(uniqueTechRes.body.filteredContacts).toBe(3);
      expect(uniqueTechRes.body.contacts).toHaveLength(3);

      const overviewRes = await request(app)
        .get("/api/campaigns/dashboard/overview")
        .set("Cookie", cookie);
      expect(overviewRes.status).toBe(200);
      expect(overviewRes.body.uniqueContacts).toBe(4);

      // 15. Bulk select_all_matching contact assignment (respecting domain filter & blocklist)
      await request(app)
        .post("/api/contacts")
        .set("Cookie", cookie)
        .send({ name: "B1", email: "b1@beta.dev", company: "Beta", role: "Eng" });
      await request(app)
        .post("/api/contacts")
        .set("Cookie", cookie)
        .send({ name: "B2", email: "b2@beta.dev", company: "Beta", role: "Eng" });
      await request(app)
        .post("/api/blocklist")
        .set("Cookie", cookie)
        .send({ email: "b2@beta.dev", reason: "No contact" });

      const bulkCampRes = await request(app)
        .post("/api/campaigns")
        .set("Cookie", cookie)
        .send({ name: "Bulk Beta Campaign" });
      const bulkCampId = bulkCampRes.body.campaign.id;

      const selectAllAddRes = await request(app)
        .post(`/api/campaigns/${bulkCampId}/contacts`)
        .set("Cookie", cookie)
        .send({ select_all_matching: true, domain: "beta.dev" });
      expect(selectAllAddRes.status).toBe(200);
      expect(selectAllAddRes.body.added).toBe(1);
      expect(selectAllAddRes.body.blockedSkipped).toBe(1);

      // 16. excludeCampaignId & paginated campaign detail prevent loading all rows into memory
      const exclRes = await request(app)
        .get(`/api/contacts/unique?domain=beta.dev&excludeCampaignId=${bulkCampId}`)
        .set("Cookie", cookie);
      expect(exclRes.status).toBe(200);
      expect(exclRes.body.filteredContacts).toBe(1);
      expect(exclRes.body.contacts.map((c: any) => c.email)).toEqual(["b2@beta.dev"]);

      const pagedCampRes = await request(app)
        .get(`/api/campaigns/${campId}?limit=1`)
        .set("Cookie", cookie);
      expect(pagedCampRes.status).toBe(200);
      expect(pagedCampRes.body.contacts).toHaveLength(1);
      expect(pagedCampRes.body.contactsTotal).toBe(3);
      expect(pagedCampRes.body.totalPages).toBe(3);
      expect(pagedCampRes.body.hasMore).toBe(true);
      expect(pagedCampRes.body.campaign.stats.total_contacts).toBe(3);

      // 17. Status filter + pagination on GET /api/campaigns, GET /api/campaigns/:id, and GET /api/campaigns/:id/contacts
      const draftCamp2 = await request(app)
        .post("/api/campaigns")
        .set("Cookie", cookie)
        .send({ name: "Draft Alpha" });
      expect(draftCamp2.status).toBe(201);

      const campPage1 = await request(app)
        .get("/api/campaigns?status=DRAFT&limit=1&page=1")
        .set("Cookie", cookie);
      expect(campPage1.status).toBe(200);
      expect(campPage1.body.campaigns).toHaveLength(1);
      expect(campPage1.body.filteredTotal).toBe(2);
      expect(campPage1.body.total).toBe(3);
      expect(campPage1.body.page).toBe(1);
      expect(campPage1.body.totalPages).toBe(2);
      expect(campPage1.body.hasMore).toBe(true);

      const campPage2 = await request(app)
        .get("/api/campaigns?status=DRAFT&limit=1&page=2")
        .set("Cookie", cookie);
      expect(campPage2.status).toBe(200);
      expect(campPage2.body.campaigns).toHaveLength(1);
      expect(campPage2.body.campaigns[0].id).not.toBe(campPage1.body.campaigns[0].id);
      expect(campPage2.body.hasMore).toBe(false);

      const campCompletedOnly = await request(app)
        .get("/api/campaigns?status=COMPLETED")
        .set("Cookie", cookie);
      expect(campCompletedOnly.status).toBe(200);
      expect(campCompletedOnly.body.filteredTotal).toBe(1);
      expect(campCompletedOnly.body.campaigns[0].id).toBe(campId);

      const campRunningOnly = await request(app)
        .get("/api/campaigns?status=RUNNING")
        .set("Cookie", cookie);
      expect(campRunningOnly.status).toBe(200);
      expect(campRunningOnly.body.filteredTotal).toBe(0);

      const badCampStatus = await request(app)
        .get("/api/campaigns?status=BOGUS")
        .set("Cookie", cookie);
      expect(badCampStatus.status).toBe(400);

      const sentContactsPage1 = await request(app)
        .get(`/api/campaigns/${campId}/contacts?status=SENT&limit=2&page=1`)
        .set("Cookie", cookie);
      expect(sentContactsPage1.status).toBe(200);
      expect(sentContactsPage1.body.contacts).toHaveLength(2);
      expect(sentContactsPage1.body.contactsTotal).toBe(3);
      expect(sentContactsPage1.body.totalPages).toBe(2);
      expect(sentContactsPage1.body.hasMore).toBe(true);

      const sentContactsPage2 = await request(app)
        .get(`/api/campaigns/${campId}/contacts?status=SENT&limit=2&page=2`)
        .set("Cookie", cookie);
      expect(sentContactsPage2.status).toBe(200);
      expect(sentContactsPage2.body.contacts).toHaveLength(1);
      expect(sentContactsPage2.body.hasMore).toBe(false);

      const detailStatusFiltered = await request(app)
        .get(`/api/campaigns/${campId}?status=QUEUED&limit=10`)
        .set("Cookie", cookie);
      expect(detailStatusFiltered.status).toBe(200);
      expect(detailStatusFiltered.body.contacts).toHaveLength(0);
      expect(detailStatusFiltered.body.contactsTotal).toBe(0);

      const badContactStatus = await request(app)
        .get(`/api/campaigns/${campId}/contacts?status=INVALID_STATUS`)
        .set("Cookie", cookie);
      expect(badContactStatus.status).toBe(400);
    } finally {
      if (prevEmailAccounts === undefined) delete process.env.EMAIL_ACCOUNTS;
      else process.env.EMAIL_ACCOUNTS = prevEmailAccounts;
    }
  });
});
