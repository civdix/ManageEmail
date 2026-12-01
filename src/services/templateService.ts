export const SUPPORTED_TEMPLATE_VARIABLES = [
  "name",
  "email",
  "company",
  "role",
  "job_url",
  "linkedin_url",
] as const;

const PLACEHOLDER_REGEX = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;

export function extractTemplateVariables(templateText = ""): string[] {
  const vars = new Set<string>();
  const str = String(templateText || "");
  for (const match of str.matchAll(PLACEHOLDER_REGEX)) {
    vars.add(match[1]);
  }
  return Array.from(vars);
}

export interface RenderedEmailResult {
  subject: string;
  body: string;
  requiredVariables: string[];
  missingVariables: string[];
  unknownVariables: string[];
  valid: boolean;
}

export function renderEmailTemplate(
  subjectTemplate: string,
  bodyTemplate: string,
  contact: Record<string, unknown> = {},
): RenderedEmailResult {
  const subjectVars = extractTemplateVariables(subjectTemplate);
  const bodyVars = extractTemplateVariables(bodyTemplate);
  const requiredVariables = Array.from(new Set([...subjectVars, ...bodyVars]));

  let customFields: Record<string, unknown> = {};
  const rawCustom = contact.customFields ?? contact.custom_fields;
  if (typeof rawCustom === "string") {
    try {
      customFields = JSON.parse(rawCustom || "{}") as Record<string, unknown>;
    } catch {
      customFields = {};
    }
  } else if (rawCustom && typeof rawCustom === "object") {
    customFields = rawCustom as Record<string, unknown>;
  }

  const values: Record<string, unknown> = {
    ...customFields,
    name: contact.name ?? "",
    email: contact.email ?? "",
    company: contact.company ?? "",
    role: contact.role ?? "",
    job_url: contact.jobUrl ?? contact.job_url ?? "",
    linkedin_url: contact.linkedinUrl ?? contact.linkedin_url ?? "",
  };

  const missingVariables: string[] = [];
  const unknownVariables: string[] = [];

  for (const varName of requiredVariables) {
    const val = values[varName];
    if (val === undefined || val === null || String(val).trim() === "") {
      missingVariables.push(varName);
    }
    if (
      !SUPPORTED_TEMPLATE_VARIABLES.includes(
        varName as (typeof SUPPORTED_TEMPLATE_VARIABLES)[number],
      ) &&
      !Object.hasOwn(customFields, varName)
    ) {
      unknownVariables.push(varName);
    }
  }

  const replaceVars = (input: string) =>
    String(input || "").replace(PLACEHOLDER_REGEX, (full, varName: string) => {
      const v = values[varName];
      if (v === undefined || v === null || String(v).trim() === "") {
        return full;
      }
      return String(v).trim();
    });

  const subject = replaceVars(subjectTemplate);
  const body = replaceVars(bodyTemplate);

  return {
    subject,
    body,
    requiredVariables,
    missingVariables,
    unknownVariables,
    valid:
      missingVariables.length === 0 &&
      subject.trim().length > 0 &&
      body.trim().length > 0,
  };
}
