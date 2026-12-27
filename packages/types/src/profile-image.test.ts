import { expect, it } from "vitest";
import { safeProfileImage } from "./auth-config";

it("keeps a local avatar but never dereferences a remote account image or accepts a disguised document", () => {
  const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  expect(safeProfileImage(png)).toBe(png);
  for (const image of [null, "", "//host.test/p.png", "https://host.test/p.png", "data:image/svg+xml;base64,PHN2Zy8+",
    "data:image/png;base64,PHN2Zy8+", png.replace("png", "jpeg"), png.replace("AC1H", "<img"),
    png.slice(0, -4), png.replace("AC1H", "AAAA".repeat(64 * 1024))])
    expect(safeProfileImage(image)).toBeUndefined();
});
