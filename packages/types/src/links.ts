import { parseUrl } from "./http-url";

/**
 * The share link of a referral code on the origin of the redirect service.
 */
export const shareUrl = (origin: string, refCode: string) =>
  `${origin.replace(/\/$/, "")}/${encodeURIComponent(refCode)}`;

/**
 * The share link of a vanity link:
 * `<refer>/<project-slug>/<link-slug>` on the origin of the redirect service.
 */
export const vanityLinkUrl = (
  referOrigin: string,
  projectSlug: string,
  slug: string,
) => `${referOrigin.replace(/\/$/, "")}/${projectSlug}/${slug}`;

/** The longest destination of a link. */
export const linkDestinationMaxLength = 2048;

/**
 * The page of a link, if RefRef may send a
 * visitor there: an absolute HTTP(S) URL without a user name or password,
 * whose origin is one of `allowedOrigins` (the Project's own hosts). An
 * `http:` page needs an `http:` origin, so a production Project accepts only
 * HTTPS. Any other value is null: the redirect service then ignores it, so it
 * can never send a visitor to another site (no open redirect).
 */
export function allowedDestination(
  candidate: string,
  allowedOrigins: readonly string[],
): string | null {
  const value = candidate.trim();
  // Only an absolute URL: `//evil.com` and `\\evil.com` have no scheme.
  if (value.length > linkDestinationMaxLength || !/^https?:\/\//i.test(value)) return null;
  const url = parseUrl(value);
  if (!url || url.username || url.password) return null;
  for (const origin of allowedOrigins) {
    const parsed = parseUrl(origin);
    if (parsed?.protocol === url.protocol && parsed.origin === url.origin) return url.href;
  }
  return null;
}
