const services = { api: 3001, refer: 3002, store: 3003, core: 3004 };

export function demoOrigins(env) {
  const urls = {};
  for (const [service, port] of Object.entries(services)) {
    const value = env[`REFREF_${service.toUpperCase()}_URL`] || `http://localhost:${port}`;
    // Refer and Store are public destinations baked into the seeded links.
    const transport = service === "core" || service === "api";
    if (value !== `http://localhost:${port}` && !(transport && value === `http://127.0.0.1:${port}`))
      throw new Error("A demo service has an unexpected origin");
    urls[service] = value;
  }
  return urls;
}

export function demoDestination(raw, origin, path) {
  const url = URL.parse(raw);
  if (!url || url.origin !== origin || url.username || url.password || url.hash ||
      (path && url.pathname !== path)) throw new Error("Unexpected demo destination");
  return url;
}
