import { classicFile, deliver } from "./paths.ts";

interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const response = await deliver(
      request.method,
      classicFile(url.pathname),
      request.headers.get("If-None-Match"),
      async (file) => {
        // Read a canonical GET through the binding, never the incoming query,
        // credentials, range or cache validators. No network fallback.
        const canonical = new Request(url.origin + file, { redirect: "manual" });
        try {
          const asset = await env.ASSETS.fetch(canonical);
          if (asset.status !== 200) return asset.status === 404 ? 404 : 502;
          return { bytes: new Uint8Array(await asset.arrayBuffer()) };
        } catch {
          // Binding failures and stream errors may include upstream details.
          return 502;
        }
      },
    );
    return new Response(response.body, response);
  },
};
