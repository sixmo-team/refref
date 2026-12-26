import type { Metadata } from "next";
import Script from "next/script";
import { refrefConfig } from "@/lib/refref-config";

// The same demo image can run with or without a reviewed source offer.
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "ACME - RefRef demo store",
  description: "A demo store that sends its signups and purchases to RefRef",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const source = process.env.REFREF_SOURCE_APP_ORIGIN;
  if (source) {
    const url = URL.parse(source);
    if (url?.protocol !== "https:" || url.origin !== source || url.port === "0")
      throw new Error("REFREF_SOURCE_APP_ORIGIN must be a bare HTTPS origin");
  }
  return (
    <html lang="en">
      <body
        style={{ margin: 0, padding: 0, fontFamily: "system-ui, sans-serif" }}
      >
        {children}
        {source && (
          <footer style={{ textAlign: "center", padding: "20px" }}>
            <a href={`${source}/source/`} rel="noreferrer">Corresponding source</a>
          </footer>
        )}

        {/* The RefRef landing script exchanges a referral handoff with the API. */}
        <Script
          src={refrefConfig.attributionScriptUrl}
          strategy="afterInteractive"
          data-api-url={refrefConfig.apiUrl}
        />
      </body>
    </html>
  );
}
