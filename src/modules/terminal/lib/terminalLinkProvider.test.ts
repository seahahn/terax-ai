import { describe, expect, it } from "vitest";
import {
  findPaths,
  findUrls,
  isRelativePath,
  splitPathSuffix,
} from "./terminalLinkProvider";

describe("findUrls", () => {
  it("matches http and https URLs", () => {
    const urls = findUrls("see http://a.com and https://b.org/x?y=1#z here");
    expect(urls.map((u) => u.text)).toEqual([
      "http://a.com",
      "https://b.org/x?y=1#z",
    ]);
  });

  it("strips trailing punctuation but keeps the URL body", () => {
    const [u] = findUrls("visit https://example.com.");
    expect(u.text).toBe("https://example.com");
    expect(u.end).toBe(u.start + "https://example.com".length);
  });

  it("strips wrapping parentheses", () => {
    const [u] = findUrls("(https://example.com/path)");
    expect(u.text).toBe("https://example.com/path");
  });
});

describe("findPaths", () => {
  it("matches absolute, home, and relative paths", () => {
    const paths = findPaths("/usr/bin ~/notes.txt ./src/main.ts ../a/b.rs");
    expect(paths.map((p) => p.path)).toEqual([
      "/usr/bin",
      "~/notes.txt",
      "./src/main.ts",
      "../a/b.rs",
    ]);
  });

  it("extracts a line number suffix", () => {
    const [p] = findPaths("error in /a/b.ts:42");
    expect(p.path).toBe("/a/b.ts");
    expect(p.line).toBe(42);
  });

  it("extracts line:col but keeps line only", () => {
    const [p] = findPaths("/a/b.ts:42:7");
    expect(p.path).toBe("/a/b.ts");
    expect(p.line).toBe(42);
  });

  it("matches bare word/word relative segments", () => {
    const [p] = findPaths("open src/index.ts now");
    expect(p.path).toBe("src/index.ts");
  });
});

describe("splitPathSuffix", () => {
  it("returns null line when no suffix", () => {
    expect(splitPathSuffix("/a/b")).toEqual({ path: "/a/b", line: null });
  });
  it("parses line and line:col", () => {
    expect(splitPathSuffix("/a/b:10")).toEqual({ path: "/a/b", line: 10 });
    expect(splitPathSuffix("/a/b:10:3")).toEqual({ path: "/a/b", line: 10 });
  });
});

describe("isRelativePath", () => {
  it("classifies relative vs absolute/home", () => {
    expect(isRelativePath("src/x.ts")).toBe(true);
    expect(isRelativePath("./x")).toBe(true);
    expect(isRelativePath("/abs")).toBe(false);
    expect(isRelativePath("~/home")).toBe(false);
  });
});
