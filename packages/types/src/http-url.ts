import { z } from "zod";

/** The Console and embedded clients also run on Safari 16.4 and Chromium 111, before URL.parse. */
export function parseUrl(input: string, base?: string): URL | null {
  try {
    return new URL(input, base);
  } catch {
    return null;
  }
}

/** An absolute HTTP(S) URL. The URL parser accepts an uppercase scheme; the
 * prefix check also rejects it, as the database `project_url_check` does. */
export const httpUrl = (message = "Enter an HTTP or HTTPS URL") =>
  z
    .url({ protocol: /^https?$/, message })
    .regex(/^https?:\/\/[^/?#\s]+/, message);

const brandImageMessage = "Enter an image address that starts with https://.";
/** The address of a brand image of a Project: an absolute HTTPS URL. */
export const brandImageUrlSchema = httpUrl(brandImageMessage)
  .startsWith("https://", brandImageMessage)
  .max(2048, "Use at most 2048 characters.");
