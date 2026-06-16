import { currentWorkspaceEnv } from "@/modules/workspace";
import { invoke } from "@tauri-apps/api/core";
import { homeDir, join } from "@tauri-apps/api/path";
import type { IBufferRange, IDisposable, ILink, Terminal } from "@xterm/xterm";
import { useTerminalLinks } from "./linkActions";

const IS_MAC =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad/.test(navigator.userAgent);

// ----- shared Meta-key tracking -----------------------------------------
// A single window-level listener shared across every terminal slot, lazily
// installed on first registration and torn down when the last provider is
// disposed (reference counted).

let metaDown = false;
let listenerRefCount = 0;

function onKeyDown(e: KeyboardEvent): void {
  if (e.metaKey) metaDown = true;
}
function onKeyUp(e: KeyboardEvent): void {
  // metaKey is false on the keyup of Meta itself; clear whenever it lifts.
  if (!e.metaKey || e.key === "Meta") metaDown = false;
}
function onBlur(): void {
  metaDown = false;
}

function installMetaListeners(): void {
  if (typeof window === "undefined") return;
  listenerRefCount += 1;
  if (listenerRefCount > 1) return;
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("keyup", onKeyUp, true);
  window.addEventListener("blur", onBlur);
}

function uninstallMetaListeners(): void {
  if (typeof window === "undefined") return;
  listenerRefCount = Math.max(0, listenerRefCount - 1);
  if (listenerRefCount > 0) return;
  window.removeEventListener("keydown", onKeyDown, true);
  window.removeEventListener("keyup", onKeyUp, true);
  window.removeEventListener("blur", onBlur);
}

export function isMetaDown(): boolean {
  return metaDown;
}

// ----- pure parsing helpers (exported for unit tests) -------------------

export type ParsedMatch = {
  /** Raw matched substring after trimming surrounding punctuation. */
  text: string;
  /** Inclusive start index within the assembled line. */
  start: number;
  /** Exclusive end index within the assembled line. */
  end: number;
};

export type ParsedUrl = ParsedMatch & { kind: "url" };

export type ParsedPath = ParsedMatch & {
  kind: "path";
  /** Path portion with any :line[:col] suffix stripped. */
  path: string;
  line: number | null;
};

// Solid URL matcher: http/https with a host and optional path/query/fragment.
const URL_RE = /\bhttps?:\/\/[^\s<>"'`)\]}]+/g;

// Path matcher: absolute (/…), home (~ or ~/…), explicit relative (./… ../…),
// or a bare word/word… segment. Each may carry a :line or :line:col suffix.
// Allows common path chars; surrounding punctuation is stripped afterwards.
const PATH_RE =
  /(?:~(?:\/[^\s:<>"'`|]+)*|\.\.?\/[^\s:<>"'`|]+|\/[^\s:<>"'`|]+|[\w.@-]+\/[^\s:<>"'`|]*)(?::\d+(?::\d+)?)?/g;

const TRAILING_PUNCT_RE = /[.,;:!?)\]}'"`>]+$/;
const LEADING_PUNCT_RE = /^[(['"`<]+/;

/** Strip wrapping quotes/parens/punctuation, returning the trimmed span. */
function trimPunctuation(
  text: string,
  start: number,
): { text: string; start: number } {
  let s = text;
  let offset = start;
  const lead = LEADING_PUNCT_RE.exec(s);
  if (lead) {
    s = s.slice(lead[0].length);
    offset += lead[0].length;
  }
  s = s.replace(TRAILING_PUNCT_RE, "");
  return { text: s, start: offset };
}

/** Split a path match into its path portion and optional line number. */
export function splitPathSuffix(raw: string): {
  path: string;
  line: number | null;
} {
  const m = /^(.*?)(?::(\d+)(?::\d+)?)?$/.exec(raw);
  if (!m) return { path: raw, line: null };
  const path = m[1] ?? raw;
  const line = m[2] != null ? Number.parseInt(m[2], 10) : null;
  return { path, line: Number.isFinite(line) ? line : null };
}

export function findUrls(text: string): ParsedUrl[] {
  const out: ParsedUrl[] = [];
  for (const m of text.matchAll(URL_RE)) {
    const idx = m.index ?? 0;
    const trimmed = trimPunctuation(m[0], idx);
    if (!trimmed.text) continue;
    out.push({
      kind: "url",
      text: trimmed.text,
      start: trimmed.start,
      end: trimmed.start + trimmed.text.length,
    });
  }
  return out;
}

export function findPaths(text: string): ParsedPath[] {
  const out: ParsedPath[] = [];
  for (const m of text.matchAll(PATH_RE)) {
    const idx = m.index ?? 0;
    const trimmed = trimPunctuation(m[0], idx);
    if (!trimmed.text) continue;
    const { path, line } = splitPathSuffix(trimmed.text);
    if (!path) continue;
    out.push({
      kind: "path",
      text: trimmed.text,
      start: trimmed.start,
      end: trimmed.start + trimmed.text.length,
      path,
      line,
    });
  }
  return out;
}

/** True if a path needs cwd resolution (relative, not absolute or home). */
export function isRelativePath(path: string): boolean {
  return !path.startsWith("/") && !path.startsWith("~");
}

// ----- buffer-line assembly --------------------------------------------

type LineMap = {
  /** Concatenated logical text across wrapped rows. */
  text: string;
  /** Per-character mapping back to buffer cell coordinates (1-based x/y). */
  cells: Array<{ x: number; y: number }>;
};

/**
 * Assemble the full logical line containing buffer row `row` (0-based),
 * walking up across xterm wrapped continuations and concatenating each row's
 * trimmed-off content while recording an index→cell map for range building.
 */
function assembleLogicalLine(term: Terminal, row: number): LineMap | null {
  const buf = term.buffer.active;
  let startRow = row;
  // Walk up while the current row is a wrapped continuation of the one above.
  while (startRow > 0) {
    const line = buf.getLine(startRow);
    if (!line?.isWrapped) break;
    startRow -= 1;
  }
  const cells: Array<{ x: number; y: number }> = [];
  let text = "";
  let y = startRow;
  for (;;) {
    const line = buf.getLine(y);
    if (!line) break;
    if (y !== startRow && !line.isWrapped) break;
    const cols = term.cols;
    const rowText = line.translateToString(false).slice(0, cols);
    for (let i = 0; i < rowText.length; i++) {
      text += rowText[i];
      // xterm buffer x is 1-based.
      cells.push({ x: i + 1, y: y + 1 });
    }
    y += 1;
  }
  if (cells.length === 0) return null;
  return { text, cells };
}

function rangeFor(map: LineMap, start: number, end: number): IBufferRange {
  const startCell = map.cells[start];
  const lastCell = map.cells[Math.min(end - 1, map.cells.length - 1)];
  return {
    start: { x: startCell.x, y: startCell.y },
    // ILink end is inclusive of the last cell.
    end: { x: lastCell.x, y: lastCell.y },
  };
}

// ----- path resolution --------------------------------------------------

let cachedHome: string | null = null;
async function resolveHome(): Promise<string> {
  if (cachedHome == null) cachedHome = await homeDir();
  return cachedHome;
}

async function resolveAbsolutePath(
  path: string,
  cwd: string | undefined,
): Promise<string | null> {
  if (path.startsWith("~")) {
    const home = await resolveHome();
    if (path === "~") return home;
    return join(home, path.slice(2));
  }
  if (path.startsWith("/")) return path;
  // Relative path: requires a cwd to anchor against.
  if (!cwd) return null;
  return join(cwd, path);
}

type StatKind = "file" | "dir" | "symlink";

async function statKind(absPath: string): Promise<StatKind | null> {
  try {
    const res = await invoke<{ kind: StatKind }>("fs_stat", {
      path: absPath,
      workspace: currentWorkspaceEnv(),
    });
    return res.kind;
  } catch {
    return null;
  }
}

// ----- provider ----------------------------------------------------------

export function registerTerminalLinkProvider(
  term: Terminal,
  ctx: { getCwd: () => string | undefined },
): IDisposable {
  installMetaListeners();

  const providerDisposable = term.registerLinkProvider({
    provideLinks(bufferLineNumber, callback) {
      // bufferLineNumber is 1-based; buffer rows are 0-based.
      void buildLinks(bufferLineNumber - 1).then(callback);
    },
  });

  async function buildLinks(row: number): Promise<ILink[] | undefined> {
    try {
      // macOS-only gesture, gated entirely on the Meta key being held.
      if (!IS_MAC || !isMetaDown()) return undefined;
      const map = assembleLogicalLine(term, row);
      if (!map) return undefined;

      const links: ILink[] = [];

      for (const url of findUrls(map.text)) {
        links.push({
          range: rangeFor(map, url.start, url.end),
          text: url.text,
          decorations: { pointerCursor: true, underline: true },
          activate: (event, text) => {
            if (!event.metaKey) return;
            useTerminalLinks.getState().requestUrl(text);
          },
        });
      }

      const cwd = ctx.getCwd();
      const pathMatches = findPaths(map.text);
      const resolved = await Promise.allSettled(
        pathMatches.map(async (p) => {
          const abs = await resolveAbsolutePath(p.path, cwd);
          if (!abs) return null;
          const kind = await statKind(abs);
          if (!kind) return null;
          return { match: p, abs, isDir: kind === "dir" };
        }),
      );

      for (const r of resolved) {
        if (r.status !== "fulfilled" || r.value == null) continue;
        const { match, abs, isDir } = r.value;
        const line = match.line;
        links.push({
          range: rangeFor(map, match.start, match.end),
          text: match.text,
          decorations: { pointerCursor: true, underline: true },
          activate: (event) => {
            if (!event.metaKey) return;
            useTerminalLinks.getState().openPathNow(abs, line, isDir);
          },
        });
      }

      if (links.length === 0) return undefined;
      links.sort(
        (a, b) =>
          a.range.start.y - b.range.start.y ||
          a.range.start.x - b.range.start.x,
      );
      return links;
    } catch {
      return undefined;
    }
  }

  return {
    dispose() {
      providerDisposable.dispose();
      uninstallMetaListeners();
    },
  };
}
