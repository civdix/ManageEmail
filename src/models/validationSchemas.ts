import { z } from "zod";
import { normalizePrimaryEmail } from "../utils/email.js";

export const contactCreateSchema = z.object({
  name: z.string().trim().max(200).optional().default(""),
  email: z
    .string()
    .trim()
    .transform((v) => normalizePrimaryEmail(v))
    .pipe(z.string().email("Valid email address is required")),
  company: z.string().trim().max(200).optional().default(""),
  role: z.string().trim().max(200).optional().default(""),
  job_url: z
    .string()
    .trim()
    .refine((v) => !v || /^https?:\/\//i.test(v), {
      message: "job_url must start with http:// or https://",
    })
    .optional()
    .default(""),
  linkedin_url: z
    .string()
    .trim()
    .refine((v) => !v || /^https?:\/\//i.test(v), {
      message: "linkedin_url must start with http:// or https://",
    })
    .optional()
    .default(""),
  source: z.string().trim().max(64).optional().default("manual"),
});

export const csvNormalizedRowSchema = z.object({
  name: z.string().trim().max(200),
  email: z.string().trim().email().toLowerCase(),
  company: z.string().trim().max(200),
  role: z.string().trim().max(200),
  job_url: z
    .string()
    .trim()
    .refine((v) => !v || /^https?:\/\//i.test(v), {
      message: "Invalid job_url (must start with http:// or https://)",
    }),
  linkedin_url: z
    .string()
    .trim()
    .refine((v) => !v || /^https?:\/\//i.test(v), {
      message: "Invalid linkedin_url (must start with http:// or https://)",
    }),
});

export const campaignConfigSchema = z
  .object({
    name: z.string().trim().min(1, "Campaign name is required").max(200),
    description: z.string().trim().max(1000).optional().default(""),
    subject_template: z.string().max(500).optional().default(""),
    body_template: z.string().max(20000).optional().default(""),
    timezone: z.string().trim().min(1).optional().default("Asia/Kolkata"),
    start_date: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "start_date must be YYYY-MM-DD")
      .nullable()
      .optional()
      .default(null),
    start_time: z
      .string()
      .trim()
      .regex(/^([01]?\d|2[0-3]):[0-5]\d$/, "Invalid start_time HH:MM")
      .optional()
      .default("09:00"),
    end_time: z
      .string()
      .trim()
      .regex(/^([01]?\d|2[0-3]):[0-5]\d$/, "Invalid end_time HH:MM")
      .optional()
      .default("18:00"),
    days_of_week: z
      .array(z.number().int().min(0).max(6))
      .min(1, "Select at least one sending day")
      .optional()
      .default([1, 2, 3, 4, 5]),
    daily_limit: z.coerce.number().int().min(1).max(500).optional().default(50),
    min_interval_seconds: z.coerce
      .number()
      .int()
      .min(0)
      .max(86400)
      .optional()
      .default(480),
    max_interval_seconds: z.coerce
      .number()
      .int()
      .min(0)
      .max(86400)
      .optional()
      .default(1020),
    open_tracking_enabled: z.boolean().optional().default(false),
    account_ids: z.array(z.coerce.number().int().positive()).optional(),
    contact_ids: z.array(z.coerce.number().int().positive()).optional(),
  })
  .superRefine((data, ctx) => {
    try {
      Intl.DateTimeFormat("en-US", { timeZone: data.timezone });
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["timezone"],
        message: `Invalid timezone: ${data.timezone}`,
      });
    }
    const [sh, sm] = data.start_time.split(":").map(Number);
    const [eh, em] = data.end_time.split(":").map(Number);
    if (eh * 60 + em <= sh * 60 + sm) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["end_time"],
        message: "End time must be later than start time",
      });
    }
    if (data.max_interval_seconds < data.min_interval_seconds) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["max_interval_seconds"],
        message: "max_interval_seconds must be >= min_interval_seconds",
      });
    }
  });

export const campaignPatchSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().max(1000).optional(),
  subject_template: z.string().max(500).optional(),
  body_template: z.string().max(20000).optional(),
  timezone: z.string().trim().min(1).optional(),
  start_date: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "start_date must be YYYY-MM-DD")
    .nullable()
    .optional(),
  start_time: z
    .string()
    .trim()
    .regex(/^([01]?\d|2[0-3]):[0-5]\d$/)
    .optional(),
  end_time: z
    .string()
    .trim()
    .regex(/^([01]?\d|2[0-3]):[0-5]\d$/)
    .optional(),
  days_of_week: z.array(z.number().int().min(0).max(6)).min(1).optional(),
  daily_limit: z.coerce.number().int().min(1).max(500).optional(),
  min_interval_seconds: z.coerce.number().int().min(0).max(86400).optional(),
  max_interval_seconds: z.coerce.number().int().min(0).max(86400).optional(),
  open_tracking_enabled: z.boolean().optional(),
  account_ids: z.array(z.coerce.number().int().positive()).optional(),
});

export const accountPatchSchema = z.object({
  daily_limit: z.coerce.number().int().min(1).max(500).optional(),
  display_name: z.string().trim().max(200).optional(),
});

export const campaignContactsAddSchema = z
  .object({
    contact_ids: z.array(z.coerce.number().int().positive()).min(1).optional(),
    select_all_matching: z.boolean().optional(),
    domain: z.string().trim().max(255).optional(),
    search: z.string().trim().max(255).optional(),
  })
  .refine(
    (d) =>
      d.select_all_matching === true ||
      (Array.isArray(d.contact_ids) && d.contact_ids.length > 0),
    {
      message: "Provide contact_ids or select_all_matching: true",
    },
  );

export const immediateSendSchema = z.object({
  contact_ids: z.array(z.coerce.number().int().positive()).optional(),
});

export const blockContactSchema = z.object({
  email: z
    .string()
    .trim()
    .transform((v) => normalizePrimaryEmail(v))
    .pipe(z.string().email("Valid email address is required")),
  reason: z.string().trim().max(500).optional().default(""),
});

export const killSwitchSchema = z.object({
  active: z.boolean().optional().default(true),
});
