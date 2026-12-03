import type { Readable } from "node:stream";
import type { IContactRepository } from "../repositories/interfaces.js";
import { normalizePrimaryEmail } from "../utils/email.js";
import type { AppLogger } from "../utils/logger.js";
import { NotFoundError } from "../utils/errors.js";
import { previewCsvImportStream } from "./csvService.js";

export function createContactService(
  contactRepo: IContactRepository,
  logger?: AppLogger,
) {
  return {
    async listContacts(filters: {
      search?: string;
      domain?: string;
      campaignId?: number;
      status?: string;
      limit?: number;
      offset?: number;
    }) {
      return contactRepo.findAll(filters);
    },

    async listUniqueContacts(
      searchOrFilters:
        | string
        | {
            search?: string;
            domain?: string;
            excludeCampaignId?: number;
            limit?: number;
            offset?: number;
          } = "",
    ) {
      return contactRepo.findUnique(searchOrFilters);
    },

    async getDirectoryStats(filters?: {
      search?: string;
      domain?: string;
      excludeCampaignId?: number;
      campaignId?: number;
      status?: string;
    }) {
      const [totalContacts, filteredContacts, domains] = await Promise.all([
        contactRepo.countContacts(),
        contactRepo.countContacts(filters),
        contactRepo.listDomainStats(),
      ]);
      return { totalContacts, filteredContacts, domains };
    },

    async getContactById(id: number) {
      const contact = await contactRepo.findById(id);
      if (!contact) throw new NotFoundError("Contact not found");
      return contact;
    },

    async createOrUpdateContact(input: {
      name: string;
      email: string;
      company: string;
      role: string;
      job_url: string;
      linkedin_url: string;
      source: string;
    }) {
      return contactRepo.createOrUpdate({
        name: input.name,
        email: normalizePrimaryEmail(input.email),
        company: input.company,
        role: input.role,
        jobUrl: input.job_url,
        linkedinUrl: input.linkedin_url,
        source: input.source,
      });
    },

    async previewImport(
      csvInput: Readable | Buffer | string,
      options: { mapping?: Record<string, string>; updateExisting?: boolean } = {},
    ) {
      const existing = await contactRepo.listAllEmails();
      return previewCsvImportStream(csvInput, {
        ...options,
        existingEmails: existing,
      });
    },

    async commitImport(
      csvInput: Readable | Buffer | string,
      options: { mapping?: Record<string, string>; updateExisting?: boolean } = {},
    ) {
      const preview = await this.previewImport(csvInput, options);
      const persisted = await contactRepo.upsertManyFromCsv(
        preview.validContacts,
      );

      logger?.info("csv_import", "Completed CSV contact import", {
        operation: "csv_import",
        inserted: persisted.inserted,
        updated: persisted.updated,
        invalid: preview.summary.invalidRows,
        duplicates: preview.summary.duplicateRows,
      });

      return {
        summary: preview.summary,
        inserted: persisted.inserted,
        updated: persisted.updated,
        importedContactIds: persisted.importedContactIds,
        invalidRows: preview.invalidRows,
        duplicateRows: preview.duplicateRows,
        missingEmailRows: preview.missingEmailRows,
        errorReportCsv: preview.errorReportCsv,
      };
    },
  };
}

export type ContactService = ReturnType<typeof createContactService>;
