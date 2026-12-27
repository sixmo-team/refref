import { describe, expect, it } from "vitest";
import { codeSuggestions, requestedCode, suggestCode } from "./codes.js";
import { historicalKey } from "./landing.js";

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

  it("uses the last available attempt, even under the smaller assisted budget", () => {
    let draws = 0;
    const stream = codeSuggestions(() => ++draws === 3 ? "abc2345" : "bastard", 3);
    expect(suggestCode(stream)).toBe("abc2345");
    expect(suggestCode(stream)).toBeNull();
  });

  it("keeps the five-draw ceiling even when every candidate is blocked", () => {
    let draws = 0;
    const stream = codeSuggestions(() => ++draws <= 5 ? "bastard" : "abc2345");
    expect(suggestCode(stream)).toBeNull();
    expect(draws).toBe(5);
    expect(suggestCode(stream)).toBeNull();
  });

  it.each([
    ["ABC123", "abc123"], ["JohnDoe", "johndoe"], ["UPPERCASE", "uppercase"],
    ["  abc123  ", "abc123"], ["\tabc123\t", "abc123"], ["\nabc123\n", "abc123"],
    ["abc123", "abc123"], ["ABC123XYZ", "abc123xyz"],
  ])("preserves the canonical tracking key of %j", (input, key) => {
    expect(historicalKey(input, false)).toBe(key);
    expect(requestedCode(input)).toBe(key);
  });

  it.each([
    ["abc1234", "abc1234"], ["xyz9876", "xyz9876"], ["test123", "test123"],
    ["ABC1234", "abc1234"], ["AbC1234", "abc1234"], ["TESTXYZ", "testxyz"],
    ["  ABC1234  ", "abc1234"], ["\tXYZ5678\n", "xyz5678"],
  ])("recognizes %j as a historical seven-character key, not necessarily a suggestion", (input, key) => {
    const canonical = historicalKey(input, false);
    expect(canonical).toBe(key);
    expect(canonical).toMatch(/^[a-z0-9]{7}$/);
    expect(requestedCode(input)).toBe(key);
  });

  it.each(["abc", "abc12", "abc12345", "abcdefghijk"])("keeps chosen %s outside the seven-character profile", input => {
    const key = historicalKey(input, false);
    expect(key).toBe(input);
    expect(key).not.toMatch(/^[a-z0-9]{7}$/);
    expect(requestedCode(input)).toBe(input);
  });

  it.each(["john-doe", "abc-123", "my-code", "user-123", "TEST-CODE-123"])("keeps %s in the vanity route only", slug => {
    expect(historicalKey(slug, true)).toBe(slug.toLowerCase());
    expect(historicalKey(slug, false)).toBeNull();
    expect(requestedCode(slug)).toBeNull();
  });

  it.each(["abc@123", "test_12", "code.12", "abc 123", "", "   "])("does not select a global key for %j", input => {
    expect(historicalKey(input, false)).toBeNull();
    expect(requestedCode(input)).toBeNull();
  });
});
