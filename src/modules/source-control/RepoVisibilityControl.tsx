import { Checkbox } from "@/components/ui/checkbox";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import {
  ArrowDown01Icon,
  FolderGitTwoIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { memo } from "react";
import type { MultiSourceControlRepo } from "./useMultiSourceControl";

function basename(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

/**
 * Path of `repoRoot` relative to `scanRoot`. Returns "." when the repo root is
 * the scan root, and falls back to the absolute path when `scanRoot` is null or
 * not a prefix.
 */
function relativePath(repoRoot: string, scanRoot: string | null): string {
  if (!scanRoot) return repoRoot;
  const root = repoRoot.replace(/\\/g, "/");
  const base = scanRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  if (root === base) return ".";
  const prefix = `${base}/`;
  if (root.startsWith(prefix)) return root.slice(prefix.length);
  return repoRoot;
}

function branchLabel(summary: MultiSourceControlRepo["summary"]): string {
  if (summary.status?.isDetached || summary.repo?.isDetached) return "detached";
  return summary.status?.branch ?? summary.repo?.branch ?? "detached";
}

type Props = {
  allRepos: MultiSourceControlRepo[];
  /** Predicate — true when a repo root is currently hidden. */
  isHidden: (repoRoot: string) => boolean;
  /** Scan root used to render each repo's relative path. */
  scanRoot: string | null;
  setRepoHidden: (repoRoot: string, hidden: boolean) => void;
  showAllRepos: () => void;
  hideAllRepos: () => void;
};

/**
 * Sticky bar pinned at the top of the multi-repo Source Control view. The
 * trigger summarizes how many repos are visible; clicking it opens a popover to
 * toggle each discovered repo's visibility. Purely presentational — visibility
 * state lives in the preference-backed multi-repo controller.
 */
export const RepoVisibilityControl = memo(function RepoVisibilityControl({
  allRepos,
  isHidden,
  scanRoot,
  setRepoHidden,
  showAllRepos,
  hideAllRepos,
}: Props) {
  const totalCount = allRepos.length;
  const visibleCount = allRepos.reduce(
    (n, r) => (isHidden(r.repoRoot) ? n : n + 1),
    0,
  );

  return (
    <div className="sticky top-0 z-10 shrink-0 border-b border-border/40 bg-card/80 backdrop-blur">
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="group flex w-full cursor-pointer items-center gap-1.5 px-2.5 py-2 text-left transition-colors hover:bg-foreground/[0.04]"
          >
            <HugeiconsIcon
              icon={FolderGitTwoIcon}
              size={12}
              strokeWidth={1.9}
              className="shrink-0 text-muted-foreground"
            />
            <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-muted-foreground">
              Repositories · {visibleCount} of {totalCount}
            </span>
            <HugeiconsIcon
              icon={ArrowDown01Icon}
              size={12}
              strokeWidth={2}
              className="shrink-0 text-muted-foreground"
            />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-72 gap-0 p-0">
          <div className="flex items-center justify-between gap-2 border-b border-border/40 px-2.5 py-2">
            <span className="text-[11px] font-medium text-muted-foreground">
              Repositories
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => showAllRepos()}
                className="cursor-pointer rounded px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
              >
                Show all
              </button>
              <button
                type="button"
                onClick={() => hideAllRepos()}
                className="cursor-pointer rounded px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground"
              >
                Hide all
              </button>
            </div>
          </div>
          <div className="max-h-80 overflow-y-auto py-1">
            {allRepos.map((repo) => {
              const hidden = isHidden(repo.repoRoot);
              const name = basename(repo.repoRoot);
              const rel = relativePath(repo.repoRoot, scanRoot);
              const branch = branchLabel(repo.summary);
              return (
                <button
                  key={repo.repoRoot}
                  type="button"
                  onClick={() => setRepoHidden(repo.repoRoot, !hidden)}
                  title={repo.repoRoot}
                  className="flex w-full cursor-pointer items-center gap-2 px-2.5 py-1.5 text-left transition-colors hover:bg-foreground/[0.04]"
                >
                  <Checkbox
                    checked={!hidden}
                    tabIndex={-1}
                    className="pointer-events-none shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[12px] font-semibold text-foreground">
                      {name}
                    </div>
                    <div className="truncate text-xs text-muted-foreground">
                      {rel}
                    </div>
                  </div>
                  <span
                    className={cn(
                      "max-w-[40%] shrink-0 truncate text-[10.5px] font-medium text-muted-foreground",
                    )}
                  >
                    {branch}
                  </span>
                </button>
              );
            })}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
});
