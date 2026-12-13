export const DEFAULT_ADMIN_EMAILS = ['jclark2251@gmail.com'];

export function parseAdminEmailSet(extraRaw?: string): Set<string> {
  const set = new Set<string>(
    DEFAULT_ADMIN_EMAILS.map((e) => e.trim().toLowerCase()).filter(Boolean)
  );
  if (typeof extraRaw === 'string' && extraRaw.trim()) {
    for (const part of extraRaw.split(/[,;\s]+/)) {
      const clean = part.trim().toLowerCase();
      if (clean && clean.includes('@')) {
        set.add(clean);
      }
    }
  }
  return set;
}

export function isAdminEmail(
  email?: string | null,
  extraRaw?: string,
  emailVerified = true
): boolean {
  if (!emailVerified || !email) return false;
  const clean = email.trim().toLowerCase();
  if (!clean) return false;
  return parseAdminEmailSet(extraRaw).has(clean);
}
