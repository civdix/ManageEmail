import { Readable } from "node:stream";
import { parse } from "csv-parse";
import { csvNormalizedRowSchema } from "../models/validationSchemas.js";
import { normalizePrimaryEmail } from "../utils/email.js";
import { ValidationError } from "../utils/errors.js";

const HEADER_ALIASES: Record<string, string[]> = {
  name: ["name", "full_name", "fullname", "contact_name", "person", "first_name"],
  email: ["email", "email_address", "e-mail", "mail", "work_email", "contact_email"],
  company: ["company", "company_name", "organization", "org", "employer"],
  role: ["role", "title", "job_title", "position", "designation"],
  job_url: ["job_url", "job_link", "url", "job", "posting_url", "apply_url"],
  linkedin_url: ["linkedin_url", "linkedin", "linkedin_profile", "profile_url"],
};

export function sanitizeCsvCell(value: unknown): string {
  const str = String(value ?? "");
  const needsPrefix = /^[=+\-@\t\r]/.test(str);
  const safe = needsPrefix ? `'${str}` : str;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function normalizeField(value: unknown): string {
  return String(value ?? "").trim();
}

export function inferColumnMapping(
  headers: string[],
  explicitMapping: Record<string, string> = {},
): Record<string, string> {
  const normalizedHeaders = new Map(
    headers.map((h) => [h.toLowerCase().replace(/[\s-]+/g, "_"), h]),
  );

  const mapping: Record<string, string> = {};
  for (const [targetField, aliases] of Object.entries(HEADER_ALIASES)) {
    const provided = explicitMapping?.[targetField];
    if (provided && headers.includes(provided)) {
      mapping[targetField] = provided;
      continue;
    }
    for (const alias of aliases) {
      if (normalizedHeaders.has(alias)) {
        mapping[targetField] = normalizedHeaders.get(alias)!;
        break;
      }
    }
  }
  return mapping;
}

export interface CsvIssue {
  rowNumber: number;
  reason: string;
  category: string;
  data: {
    rowNumber: number;
    name: string;
    email: string;
    company: string;
    role: string;
    job_url: string;
    linkedin_url: string;
  };
}

export interface CsvImportPreview {
  headers: string[];
  mapping: Record<string, string>;
  summary: {
    totalRows: number;
    validRows: number;
    invalidRows: number;
    duplicateRows: number;
    missingEmailRows: number;
  };
  validContacts: Array<{
    rowNumber: number;
    action: "insert" | "update";
    name: string;
    email: string;
    company: string;
    role: string;
    job_url: string;
    linkedin_url: string;
    raw: Record<string, unknown>;
  }>;
  invalidRows: CsvIssue[];
  duplicateRows: CsvIssue[];
  missingEmailRows: CsvIssue[];
  errorReportCsv: string;
}

export function buildErrorReportCsv(errorItems: CsvIssue[]): string {
  const header = [
    "row_number",
    "category",
    "reason",
    "name",
    "email",
    "company",
    "role",
    "job_url",
    "linkedin_url",
  ].join(",");

  const lines = (errorItems || []).map((item) => {
    const d = item.data || ({} as CsvIssue["data"]);
    return [
      sanitizeCsvCell(item.rowNumber),
      sanitizeCsvCell(item.category),
      sanitizeCsvCell(item.reason),
      sanitizeCsvCell(d.name || ""),
      sanitizeCsvCell(d.email || ""),
      sanitizeCsvCell(d.company || ""),
      sanitizeCsvCell(d.role || ""),
      sanitizeCsvCell(d.job_url || ""),
      sanitizeCsvCell(d.linkedin_url || ""),
    ].join(",");
  });

  return [header, ...lines].join("\r\n");
}

/**
 * Streamingly parse CSV input using `csv-parse` so large CSV files do not require
 * monolithic full-array string splitting, then validate each row via Zod.
 */
export async function previewCsvImportStream(
  input: Readable | Buffer | string,
  options: {
    mapping?: Record<string, string>;
    existingEmails?: Iterable<string>;
    updateExisting?: boolean;
  } = {},
): Promise<CsvImportPreview> {
  const stream =
    input instanceof Readable
      ? input
      : Readable.from(
          typeof input === "string"
            ? Buffer.from(input.replace(/^\uFEFF/, ""), "utf8")
            : input,
        );

  const parser = stream.pipe(
    parse({
      bom: true,
      skip_empty_lines: true,
      relax_column_count: true,
      trim: false,
    }),
  );

  let headers: string[] = [];
  let mapping: Record<string, string> = {};
  let mappedColumnNames = new Set<string>();
  const existingEmails = new Set(
    Array.from(options.existingEmails || []).map((e) =>
      String(e).trim().toLowerCase(),
    ),
  );
  const seenInCsv = new Set<string>();
  const validContacts: CsvImportPreview["validContacts"] = [];
  const invalidRows: CsvIssue[] = [];
  const duplicateRows: CsvIssue[] = [];
  const missingEmailRows: CsvIssue[] = [];
  let totalRows = 0;

  try {
    let rowIndex = 0;
    for await (const rawRow of parser as AsyncIterable<string[]>) {
      rowIndex += 1;
      const cells = rawRow.map((c) => String(c ?? ""));
      if (cells.every((c) => c.trim() === "")) continue;

      if (headers.length === 0) {
        headers = cells.map((h, idx) => normalizeField(h) || `column_${idx + 1}`);
        mapping = inferColumnMapping(headers, options.mapping || {});
        mappedColumnNames = new Set(
          Object.values(mapping).filter(
            (v): v is string => typeof v === "string" && v.length > 0,
          ),
        );
        continue;
      }

      totalRows += 1;
      const rawRecord: Record<string, string> = {};
      headers.forEach((h, i) => {
        rawRecord[h] = cells[i] ?? "";
      });

      const contact = {
        rowNumber: rowIndex,
        name: normalizeField(mapping.name ? rawRecord[mapping.name] : ""),
        email: normalizePrimaryEmail(
          mapping.email ? rawRecord[mapping.email] : "",
        ),
        company: normalizeField(
          mapping.company ? rawRecord[mapping.company] : "",
        ),
        role: normalizeField(mapping.role ? rawRecord[mapping.role] : ""),
        job_url: normalizeField(
          mapping.job_url ? rawRecord[mapping.job_url] : "",
        ),
        linkedin_url: normalizeField(
          mapping.linkedin_url ? rawRecord[mapping.linkedin_url] : "",
        ),
      };

      if (!contact.email) {
        const issue: CsvIssue = {
          rowNumber: rowIndex,
          reason: "Missing email address",
          category: "missing_email",
          data: contact,
        };
        missingEmailRows.push(issue);
        invalidRows.push(issue);
        continue;
      }

      const zodCheck = csvNormalizedRowSchema.safeParse(contact);
      if (!zodCheck.success) {
        const firstIssue = zodCheck.error.issues[0];
        const fieldName = String(firstIssue?.path?.[0] || "field");
        invalidRows.push({
          rowNumber: rowIndex,
          reason:
            fieldName === "email"
              ? `Invalid email format: ${contact.email}`
              : firstIssue?.message || "Invalid row",
          category: fieldName.includes("url") ? "invalid_url" : "invalid_email",
          data: contact,
        });
        continue;
      }

      if (seenInCsv.has(contact.email)) {
        duplicateRows.push({
          rowNumber: rowIndex,
          reason: `Duplicate email inside CSV: ${contact.email}`,
          category: "duplicate_in_csv",
          data: contact,
        });
        continue;
      }

      seenInCsv.add(contact.email);
      const alreadyExists = existingEmails.has(contact.email);
      if (alreadyExists) {
        duplicateRows.push({
          rowNumber: rowIndex,
          reason: `Email already exists in contacts database: ${contact.email}`,
          category: "existing_contact",
          data: contact,
        });
        if (!options.updateExisting) {
          continue;
        }
      }

      const customRaw: Record<string, string> = {};
      for (const h of headers) {
        if (mappedColumnNames.has(h)) continue;
        const val = normalizeField(rawRecord[h]);
        if (val) customRaw[h] = val;
      }

      validContacts.push({
        ...contact,
        raw: customRaw,
        action: alreadyExists ? "update" : "insert",
      });
    }
  } catch (err) {
    throw new ValidationError(
      `Malformed CSV: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return {
    headers,
    mapping,
    summary: {
      totalRows,
      validRows: validContacts.length,
      invalidRows: invalidRows.length,
      duplicateRows: duplicateRows.length,
      missingEmailRows: missingEmailRows.length,
    },
    validContacts,
    invalidRows,
    duplicateRows,
    missingEmailRows,
    errorReportCsv: buildErrorReportCsv([...invalidRows, ...duplicateRows]),
  };
}
