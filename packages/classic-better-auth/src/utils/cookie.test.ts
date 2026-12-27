import { describe, expect, it } from "vitest";
import { extractRefcodeFromContext, extractRefcodeFromRequest } from "./cookie";

const cookie = "refref_refcode=old%32; refref-refcode=fresh; refref_handle=hdl_1";
const headers = new Headers({ cookie });
const request = new Request("https://shop.example/", { headers });

describe("classic signup attribution", () => {
  it("decodes only the chosen cookie for HTTP and direct server calls", () => {
    for (const source of [request, headers, { Cookie: cookie }, { headers: { cookie } }]) {
      expect(extractRefcodeFromRequest(source)).toBe("fresh");
      expect(extractRefcodeFromRequest(source, "refref_refcode")).toBe("old2");
    }
    expect(extractRefcodeFromRequest({ headers: "unrelated", cookie })).toBe("fresh");
    expect(extractRefcodeFromContext({ request })).toBe("fresh");
    expect(extractRefcodeFromContext({ headers }, "refref_refcode")).toBe("old2");
    const custom = { Cookie: `campaign=abc%2520; ${cookie}` };
    expect(extractRefcodeFromRequest({ headers: custom }, "campaign")).toBe("abc%20");
    expect(extractRefcodeFromContext({ headers: custom }, "campaign")).toBe("abc%20");
  });

  it("never falls back to another name or stale request headers", () => {
    const other = { cookie: "refref_refcode=old; refref_handle=hdl_1" };
    expect(extractRefcodeFromContext({ headers: other, request })).toBeUndefined();
    expect(extractRefcodeFromRequest({ headers: other })).toBeUndefined();
    expect(extractRefcodeFromRequest({ cookie: "refref-refcode=" })).toBeUndefined();
    expect(extractRefcodeFromContext({})).toBeUndefined();
  });
});
