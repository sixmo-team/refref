/** Only the isolated demo's browser-facing origins, never a private installation. */
export function demoOrigin(value: string | undefined, port: 3001 | 3005) {
  const local = `http://localhost:${port}`;
  if (!value || value === local) return local;
  if (value === `http://127.0.0.1:${port}`) return value;
  throw new Error("Unexpected ACME demo origin");
}

export const refrefConfig = {
  get apiUrl() {
    return demoOrigin(process.env.NEXT_PUBLIC_REFREF_API_URL, 3001);
  },
  get assetsUrl() {
    return demoOrigin(process.env.NEXT_PUBLIC_REFREF_ASSETS_URL, 3005);
  },
  get attributionScriptUrl() {
    return `${this.assetsUrl}/scripts/attribution.js`;
  },
  get widgetScriptUrl() {
    return `${this.assetsUrl}/scripts/widget.js`;
  },
};
