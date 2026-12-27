/** B/F product metadata is free text. Only these audience hints have widget semantics. */
export function widgetAudience(metadata: string | null) {
  if (!metadata) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(metadata);
  } catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  if (!parsed || typeof parsed !== "object" || !Object.hasOwn(parsed, "targetAudience")) return;
  const value = (parsed as Record<string, unknown>).targetAudience;
  return value === "professional" || value === "consumer" || value === "tech" ? value : undefined;
}
