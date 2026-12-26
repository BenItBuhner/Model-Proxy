import { describe, expect, test } from "bun:test";
import { clampOutputTokens } from "../src/routing/executor";

describe("clampOutputTokens", () => {
  test("caps Groq at its 65536 output-token limit", () => {
    expect(clampOutputTokens(200_000, "groq")).toBe(65536);
    expect(clampOutputTokens(65536, "groq")).toBe(65536);
    expect(clampOutputTokens(1024, "groq")).toBe(1024);
  });

  test("leaves other providers and missing values alone", () => {
    expect(clampOutputTokens(200_000, "openai")).toBe(200_000);
    expect(clampOutputTokens(200_000, undefined)).toBe(200_000);
    expect(clampOutputTokens(undefined, "groq")).toBeUndefined();
    expect(clampOutputTokens("12", "groq")).toBeUndefined();
  });
});
