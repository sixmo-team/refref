import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import RootLayout from "./layout";

afterEach(() => { vi.unstubAllEnvs(); });

it("sourceOffer: only the admitted runtime Console supplies the store's source link", () => {
  const render = () => renderToStaticMarkup(<RootLayout>Store</RootLayout>);
  vi.stubEnv("REFREF_SOURCE_APP_ORIGIN", undefined);
  expect(render()).not.toContain("Corresponding source");
  vi.stubEnv("REFREF_SOURCE_APP_ORIGIN", "https://console.test:4310");
  vi.stubEnv("REFREF_API_KEY", "synthetic-store-key");
  expect(render()).not.toContain("synthetic-store-key");
  expect(render()).toMatch(/href="https:\/\/console\.test:4310\/source\/"[^>]*>Corresponding source<\/a>/);
  for (const origin of ["http://app.test", "https://user@app.test", "https://app.test/path", "https://app.test:0"]) {
    vi.stubEnv("REFREF_SOURCE_APP_ORIGIN", origin);
    expect(render).toThrow("REFREF_SOURCE_APP_ORIGIN");
  }
});
