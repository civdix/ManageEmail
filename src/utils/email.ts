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
