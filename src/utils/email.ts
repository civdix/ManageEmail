/**
 * Normalize an email address to its primary address by trimming, lowercasing,
 * and stripping any `+tag` subaddress from the local part
 * (e.g. `user+source@gmail.com` -> `user@gmail.com`).
 */
export function normalizePrimaryEmail(raw: unknown): string {
  const trimmed = String(raw ?? "").trim().toLowerCase();
  const atIdx = trimmed.indexOf("@");
  if (atIdx <= 0) return trimmed;
  const localPart = trimmed.slice(0, atIdx);
  const domainPart = trimmed.slice(atIdx + 1);
  const plusIdx = localPart.indexOf("+");
  if (plusIdx === -1) return `${localPart}@${domainPart}`;
  const primaryLocal = localPart.slice(0, plusIdx);
  if (!primaryLocal) return "";
  return `${primaryLocal}@${domainPart}`;
}

/**
 * Normalize a domain filter string (trim, strip leading `@`, lowercase).
 */
export function normalizeDomainFilter(raw: unknown): string {
  return String(raw ?? "")
    .trim()
    .replace(/^@+/, "")
    .toLowerCase();
}

/**
 * Extract the lowercase domain portion of an email address, or empty string if invalid.
 */
export function extractEmailDomain(email: unknown): string {
  const normalized = String(email ?? "").trim().toLowerCase();
  const atIdx = normalized.lastIndexOf("@");
  if (atIdx <= 0 || atIdx === normalized.length - 1) return "";
  return normalized.slice(atIdx + 1);
}
