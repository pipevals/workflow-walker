import { describe, expect, test } from "bun:test";
import { resolveDotPath, resolveTemplate, DotPathError } from "../core/dot-path.js";

describe("resolveDotPath", () => {
  test("resolves nested path", () => {
    const obj = { a: { b: { c: 42 } } };
    expect(resolveDotPath(obj, "a.b.c")).toBe(42);
  });

  test("resolves single key", () => {
    expect(resolveDotPath({ name: "test" }, "name")).toBe("test");
  });

  test("returns null value without error", () => {
    expect(resolveDotPath({ a: null }, "a")).toBe(null);
  });

  test("throws on missing intermediate key", () => {
    const obj = { a: { b: 1 } };
    expect(() => resolveDotPath(obj, "a.x.y")).toThrow(DotPathError);
  });

  test("throws on null intermediate", () => {
    const obj = { a: null };
    expect(() => resolveDotPath(obj, "a.b")).toThrow(DotPathError);
  });

  test("throws on undefined root", () => {
    expect(() => resolveDotPath(undefined, "a")).toThrow(DotPathError);
  });

  test("resolves array index via string key", () => {
    const obj = { items: ["a", "b", "c"] };
    expect(resolveDotPath(obj, "items.1")).toBe("b");
  });
});

describe("resolveTemplate", () => {
  // Auto-wire falls back to the node id (a UUID) when a node has no slug.
  test("resolves a whole-string dot-path through a hyphenated node id", () => {
    const id = "3f2a6c1e-9b7d-4c2a-8f1e-2d5b7a9c0e41";
    const context = {
      steps: { [id]: { text: "hello", score: 0.9 } },
      trigger: {},
    };

    expect(resolveTemplate(`steps.${id}.text`, context)).toBe("hello");
    expect(resolveTemplate(`steps.${id}.score`, context)).toBe(0.9);
  });

  test("resolves dot-path strings starting with steps.", () => {
    const ctx = { steps: { n1: { score: 0.9 } }, trigger: {} };
    expect(resolveTemplate("steps.n1.score", ctx)).toBe(0.9);
  });

  test("resolves dot-path strings starting with trigger.", () => {
    const ctx = { steps: {}, trigger: { prompt: "hello" } };
    expect(resolveTemplate("trigger.prompt", ctx)).toBe("hello");
  });

  test("leaves non-dot-path strings untouched", () => {
    const ctx = { steps: {}, trigger: {} };
    expect(resolveTemplate("just a string", ctx)).toBe("just a string");
  });

  test("recursively resolves objects", () => {
    const ctx = { steps: { n1: { val: 42 } }, trigger: {} };
    const result = resolveTemplate({ key: "steps.n1.val", other: "static" }, ctx);
    expect(result).toEqual({ key: 42, other: "static" });
  });

  test("recursively resolves arrays", () => {
    const ctx = { steps: { n1: { a: 1 } }, trigger: {} };
    const result = resolveTemplate(["steps.n1.a", "plain"], ctx);
    expect(result).toEqual([1, "plain"]);
  });

  test("passes through numbers and booleans", () => {
    const ctx = { steps: {}, trigger: {} };
    expect(resolveTemplate(42, ctx)).toBe(42);
    expect(resolveTemplate(true, ctx)).toBe(true);
  });

  test("interpolates ${steps.X.Y} within a string", () => {
    const ctx = {
      steps: { gen: { text: "Hello world" } },
      trigger: { prompt: "Say hi" },
    };
    const result = resolveTemplate(
      "Evaluate this response: ${steps.gen.text} for prompt: ${trigger.prompt}",
      ctx,
    );
    expect(result).toBe("Evaluate this response: Hello world for prompt: Say hi");
  });

  test("interpolates {{steps.X.Y}} within a string", () => {
    const ctx = { steps: { gen: { text: "Hello world" } }, trigger: {} };
    const result = resolveTemplate("Response: {{steps.gen.text}}", ctx);
    expect(result).toBe("Response: Hello world");
  });

  test("interpolates mixed ${} and {{}} in same string", () => {
    const ctx = { steps: { a: { v: "A" } }, trigger: { q: "Q" } };
    const result = resolveTemplate("${steps.a.v} and {{trigger.q}}", ctx);
    expect(result).toBe("A and Q");
  });

  test("interpolation converts non-string values to strings", () => {
    const ctx = { steps: { n1: { score: 0.95 } }, trigger: {} };
    const result = resolveTemplate("Score is ${steps.n1.score}", ctx);
    expect(result).toBe("Score is 0.95");
  });

  test("interpolation throws on missing path", () => {
    const ctx = { steps: {}, trigger: {} };
    expect(() => resolveTemplate("Value: ${steps.missing.key}", ctx)).toThrow(DotPathError);
  });

  test("leaves ${non.dotpath} expressions untouched", () => {
    const ctx = { steps: {}, trigger: {} };
    expect(resolveTemplate("Price: ${amount}", ctx)).toBe("Price: ${amount}");
  });

  test("whole-string dot-path still returns raw non-string types", () => {
    const ctx = { steps: { n1: { score: 0.9 } }, trigger: {} };
    expect(resolveTemplate("steps.n1.score", ctx)).toBe(0.9);
  });

  test("string starting with steps. but containing extra text is not a whole-string dot-path", () => {
    const ctx = { steps: { foo: { bar: "val" } }, trigger: {} };
    expect(resolveTemplate("steps.foo.bar extra text", ctx)).toBe("steps.foo.bar extra text");
  });

  test.each([
    ["never closed", "a ${steps.n1.a and {{trigger.b"],
    ["without a path", "${steps.} {{trigger.}}"],
    ["closed by one brace of two", "{{steps.n1.a} b"],
  ])("leaves a reference %s as it is", (_what, text) => {
    expect(resolveTemplate(text, { steps: {}, trigger: {} })).toBe(text);
  });

  test("resolves a reference behind one that isn't closed", () => {
    const ctx = { steps: { n1: { a: "A" } }, trigger: { q: "Q" } };
    expect(resolveTemplate("{{steps.x ${trigger.q} {{steps.n1.a}} ${steps.", ctx)).toBe(
      "{{steps.x Q A ${steps.",
    );
  });

  test("a reference reaches to the first closing brace", () => {
    const ctx = { steps: { n1: { a: "A" } }, trigger: { q: "n1" } };
    expect(() => resolveTemplate("${steps.${trigger.q}.a}", ctx)).toThrow(
      new DotPathError("steps.${trigger.q"),
    );
  });

  // Reading on to the end of the text from each opening took ten seconds here.
  test.each([
    "${steps.".repeat(50_000),
    "{{steps.".repeat(50_000),
    `${"{{steps.".repeat(50_000)}}`,
  ])("reads a long text of references that aren't closed in one pass", (text) => {
    expect(resolveTemplate(text, { steps: {} })).toBe(text);
  });

  test("labels with spaces use interpolation syntax, not whole-string dot-path", () => {
    const ctx = {
      steps: { "Collect Responses": { response_a: "hello" } },
      trigger: {},
    };
    expect(resolveTemplate("${steps.Collect Responses.response_a}", ctx)).toBe("hello");
  });
});
