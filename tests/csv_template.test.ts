import { describe, expect, it } from "vitest";
import {
  previewCsvImportStream,
  sanitizeCsvCell,
} from "../src/services/csvService.js";
import { renderEmailTemplate } from "../src/services/templateService.js";
import {
  assertEmailTransition,
  canTransitionEmailStatus,
} from "../src/models/emailStateMachine.js";
import { normalizePrimaryEmail } from "../src/utils/email.js";

describe("CSV streaming parser, validation, and email state machine", () => {
  it("parses arbitrary column order, BOM, quoted commas, and escaped quotes via csv-parse", async () => {
    const csv =
      "\uFEFFcompany,email,name,role,job_url,linkedin_url\r\n" +
      '"Acme, Inc.",ALICE@Example.com,"Alice ""Dev"" Smith",Backend SDE,https://acme.com/jobs/1,https://linkedin.com/in/alice\r\n' +
      "Beta Corp,bob@beta.io,Bob Lee,Platform Engineer,,\r\n";

    const preview = await previewCsvImportStream(csv, {
      existingEmails: ["bob@beta.io"],
    });
    expect(preview.summary.totalRows).toBe(2);
    expect(preview.summary.validRows).toBe(1);
    expect(preview.summary.duplicateRows).toBe(1);
    expect(preview.validContacts[0].email).toBe("alice@example.com");
    expect(preview.validContacts[0].company).toBe("Acme, Inc.");
    expect(preview.validContacts[0].name).toBe('Alice "Dev" Smith');
  });

  it("detects missing email, invalid email, invalid URLs, duplicates, and neutralizes formula injection", async () => {
    const csv = [
      "name,email,company,role,job_url,linkedin_url",
      "NoEmail,,Acme,SDE,https://acme.com,https://linkedin.com/in/1",
      "BadEmail,not-an-email,Acme,SDE,https://acme.com,",
      "BadUrl,ok@acme.com,Acme,SDE,javascript:alert(1),",
      "=CMD(),dup@acme.com,Acme,SDE,https://acme.com,",
      "Dup2,dup@acme.com,Acme,SDE,https://acme.com,",
    ].join("\n");

    const preview = await previewCsvImportStream(csv);
    expect(preview.summary.totalRows).toBe(5);
    expect(preview.summary.validRows).toBe(1);
    expect(preview.summary.missingEmailRows).toBe(1);
    expect(preview.summary.invalidRows).toBe(3);
    expect(preview.summary.duplicateRows).toBe(1);

    expect(sanitizeCsvCell("=SUM(A1:A2)")).toBe("'=SUM(A1:A2)");
    expect(sanitizeCsvCell("+1+1")).toBe("'+1+1");
    expect(sanitizeCsvCell("@malicious")).toBe("'@malicious");
    expect(preview.errorReportCsv).toMatch(/not-an-email/);
  });

  it("renders template variables safely and flags missing required variables", () => {
    const ok = renderEmailTemplate(
      "Referral for {{role}} at {{company}}",
      "Hi {{name}}, saw {{job_url}} and {{linkedin_url}}.",
      {
        name: "Priya",
        email: "priya@corp.com",
        company: "Corp",
        role: "SDE-2",
        jobUrl: "https://corp.com/j1",
        linkedinUrl: "https://linkedin.com/in/priya",
      },
    );
    expect(ok.valid).toBe(true);
    expect(ok.missingVariables).toEqual([]);
    expect(ok.subject).toBe("Referral for SDE-2 at Corp");
    expect(ok.body).toMatch(/Hi Priya,/);

    const missing = renderEmailTemplate(
      "Referral at {{company}}",
      "Hi {{name}}, role {{role}}",
      { name: "Priya", email: "priya@corp.com", company: "Corp", role: "" },
    );
    expect(missing.valid).toBe(false);
    expect(missing.missingVariables).toEqual(["role"]);
  });

  it("strips +tag subaddressing to primary email during normalization and deduplication", async () => {
    expect(normalizePrimaryEmail("Alice.Smith+LinkedIn@Gmail.com")).toBe(
      "alice.smith@gmail.com",
    );
    expect(normalizePrimaryEmail("bob+src1+src2@company.com")).toBe(
      "bob@company.com",
    );
    expect(normalizePrimaryEmail("+bad@gmail.com")).toBe("");

    const csv = [
      "name,email,company,role",
      "Alice One,alice+linkedin@gmail.com,Acme,SDE",
      "Alice Two,alice+jobboard@gmail.com,Acme,SDE",
      "Bob,bob+referral@corp.io,Corp,PM",
    ].join("\n");

    const preview = await previewCsvImportStream(csv);
    expect(preview.summary.totalRows).toBe(3);
    expect(preview.summary.validRows).toBe(2);
    expect(preview.summary.duplicateRows).toBe(1);
    expect(preview.validContacts[0].email).toBe("alice@gmail.com");
    expect(preview.validContacts[1].email).toBe("bob@corp.io");
  });

  it("enforces centralized EmailStateMachine valid and invalid transitions", () => {
    expect(canTransitionEmailStatus("QUEUED", "SCHEDULED")).toBe(true);
    expect(canTransitionEmailStatus("SCHEDULED", "SENDING")).toBe(true);
    expect(canTransitionEmailStatus("SENDING", "SENT")).toBe(true);
    expect(canTransitionEmailStatus("SENT", "REPLIED")).toBe(true);
    expect(canTransitionEmailStatus("QUEUED", "SENT")).toBe(false);
    expect(canTransitionEmailStatus("REPLIED", "SCHEDULED")).toBe(false);
    expect(() => assertEmailTransition("CANCELLED", "SENT")).toThrow(
      /Invalid email job status transition/,
    );
  });

  it("omits standard mapped columns from raw customFields while preserving extra columns", async () => {
    const csv = [
      "name,email,company,role,team",
      "Priya,priya@corp.com,Corp,SDE,Payments",
      "Rahul,rahul@corp.com,Corp,PM,",
    ].join("\n");

    const preview = await previewCsvImportStream(csv);
    expect(preview.validContacts[0].raw).toEqual({ team: "Payments" });
    expect(preview.validContacts[1].raw).toEqual({});
  });
});
