import { isDeepStrictEqual } from "node:util";
import { isIP } from "node:net";

const serviceKeys = {
  core: "CORE_URL", api: "API_URL", app: "APP_URL", auth: "AUTH_APP_URL",
  refer: "REFERRAL_HOST_URL", assets: "ASSETS_URL", partner: "PARTNER_ORIGIN",
};

// Literal DNS names only: these become TLS SANs and nginx server_name values.
function validateHosts(urls) {
  const names = new Set();
  for (const raw of urls) {
    const url = URL.parse(raw);
    if (!url || url.protocol !== "https:" || url.origin !== raw || url.port === "0" ||
        url.hostname.length > 253 || isIP(url.hostname) || names.has(url.hostname) ||
        !url.hostname.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))
      throw new Error("Expected separate, canonical TLS service origins");
    names.add(url.hostname);
  }
}

export function classicOrigins(source) {
  const { CLASSIC_API_ORIGIN: api, CLASSIC_REFER_ORIGIN: refer, CLASSIC_ASSETS_ORIGIN: assets } = source;
  if (!api && !refer && !assets) return undefined;
  validateHosts([api, refer, assets, ...Object.values(serviceKeys).map(key => source[key]).filter(Boolean)]);
  return { api, refer, assets };
}

export function privateProfile(source) {
  const origins = Object.fromEntries(Object.entries(serviceKeys).map(([name, key]) => [name, source[key]]));
  validateHosts(Object.values(origins));
  const classic = classicOrigins(source);
  if (source.DISABLE_SIGN_UP !== "true" || source.ENABLE_PASSWORD_AUTH !== "true" ||
      source.ENABLED_SOCIAL_AUTH !== "" || source.ENABLE_MAGIC_LINK_AUTH !== "false" ||
      source.TRUSTED_ORIGINS !== `${origins.app},${origins.auth}`)
    throw new Error("Unsupported private authentication profile");
  return { origins, classic: classic ?? null, methods: { password: true, signUp: false, magic: false, google: false } };
}

export function requireBuildProfile(source, built) {
  const profile = privateProfile(source);
  if (!isDeepStrictEqual(built, profile)) throw new Error("Runtime differs from the public build");
  return profile;
}
