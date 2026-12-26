import { describe, expect, it } from "vitest";
import { codeSuggestions, requestedCode, suggestCode } from "./codes.js";

describe("legacyCodes", () => {
  it("keeps the user's choice and checks ASCII before folding case", () => {
    expect(requestedCode("  AnNa10 ")).toBe("anna10");
    expect(requestedCode("abc")).toBe("abc");
    expect(requestedCode(" ".repeat(32) + "A".repeat(32))).toBe("a".repeat(32));
    for (const bad of ["ab", "A".repeat(33), " ".repeat(62) + "abc", "John-Doe", "HeAlTh", "Kaa", "Anna 10", "fuck", null])
      expect(requestedCode(bad)).toBeNull();
  });

  it("rejects words from the historical dictionary and stops after exactly five draws", () => {
    let draws = 0;
    const stream = codeSuggestions(() => ++draws <= 4 ? "bastard" : "abc2345");
    expect(suggestCode(stream)).toBe("abc2345");
    expect(suggestCode(stream)).toBeNull();
    expect(draws).toBe(5);
    expect(suggestCode(codeSuggestions(() => "bastard"))).toBeNull();
  });

  it("limits assisted enrollment to three draws, including filtered values", () => {
    let draws = 0;
    const stream = codeSuggestions(() => ++draws === 2 ? "abc2345" : "bastard", 3);
    expect([...stream]).toEqual(["abc2345"]);
    expect(draws).toBe(3);
  });
  it("does not give SQL retries a new draw budget", () => {
    let draws = 0;
    const stream = codeSuggestions(() => `abc234${++draws + 1}`);
    expect(suggestCode(stream)).toBe("abc2342");
    expect([...stream]).toEqual(["abc2343", "abc2344", "abc2345", "abc2346"]);
    expect(suggestCode(stream)).toBeNull();
    expect(draws).toBe(5);
  });
});
