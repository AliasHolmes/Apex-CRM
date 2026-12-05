/**
 * Consumer mailbox domains that must never be treated as a company domain.
 * Shared by CSV export and lead dedupe so the two cannot drift apart.
 */
export const GENERIC_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com',
  'yahoo.com',
  'hotmail.com',
  'outlook.com',
  'live.com',
  'msn.com',
  'icloud.com',
  'proton.me',
  'protonmail.com',
  'aol.com',
  'mail.com',
  'zoho.com',
  'gmx.com',
  'yandex.com',
]);
