/**
 * Provider-limit classification, shared by every seat. Applied only to the
 * error text of a call that failed, never to a completed answer.
 */

export type LimitKind = "provider_quota" | "provider_auth";

// Phrases providers use for an exhausted account. A bare "quota", "limit
// exceeded" or "401" is too common in ordinary errors to count.
export const QUOTA_RE =
  /(?:reached|hit|exceeded|exhausted)[^.\n]{0,24}quota|quota[^.\n]{0,24}(?:exceeded|exhausted|reached)|insufficient_quota|rate.?limit|resource.?exhausted|\b429\b|too many requests|usage limit|(?:hour|daily|weekly|session) limit (?:reached|exceeded)|out of credits/i;
export const AUTH_RE =
  /not (?:signed|logged) in|sign[- ]?in required|please (?:sign|log) ?in|unauthori[sz]ed|unauthenticated|authenticat(?:e|ion) (?:required|failed)|login required/i;

/**
 * provider_quota / provider_auth, or null. Only the first non-empty line is
 * read: that is the CLI's own error; later lines can be the model's output.
 */
export function classifyLimitText(text: string): LimitKind | null {
  const line = (text.split(/\r?\n/).find((l) => l.trim()) ?? "").slice(0, 400);
  if (QUOTA_RE.test(line)) return "provider_quota";
  if (AUTH_RE.test(line)) return "provider_auth";
  return null;
}
