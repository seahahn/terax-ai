import { native, type GitRepoInfo } from "@/modules/ai/lib/native";
import { setScmHiddenRepositories } from "@/modules/settings/store";
import { useWorkspaceEnvStore, workspaceScopeKey } from "@/modules/workspace";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AUTO_FETCH_THROTTLE_MS,
  getContextualAction,
  normalizeError,
  touchAutoFetch,
  useSourceControl,
  type SourceControlRefreshMode,
  type SourceControlRemoteAction,
  type SourceControlRemoteActionMode,
  type SourceControlRemoteActionResult,
  type SourceControlSummary,
} from "./useSourceControl";

export type MultiSourceControlRepo = {
  repoRoot: string;
  summary: SourceControlSummary;
};

export type MultiSourceControl = {
  /** True while detection is enabled and produced a usable repo list. */
  active: boolean;
  /** Full discovered repo list, including ones the user has hidden. */
  allRepos: MultiSourceControlRepo[];
  /** Visible subset of {@link allRepos} (full list minus hidden roots). */
  repos: MultiSourceControlRepo[];
  isDiscovering: boolean;
  discoverError: string | null;
  /** Aggregate changed-file count across the VISIBLE repos (drives the rail badge). */
  changedCount: number;
  /** Scan root the repos were discovered beneath; used for relative paths. */
  scanRoot: string | null;
  /** Re-runs discovery and refreshes every repo's status. */
  refresh: (options?: { remote?: SourceControlRefreshMode }) => Promise<void>;
  /** Hide/show a single repo by its root, persisting to preferences. */
  setRepoHidden: (repoRoot: string, hidden: boolean) => void;
  /** Reveal every currently-discovered repo. */
  showAllRepos: () => void;
  /** Hide every currently-discovered repo. */
  hideAllRepos: () => void;
};

/**
 * Per-repo state machine for one known repo root. Mirrors the TTL/throttle/
 * dedup/remote-action behavior of {@link useSourceControl}, but keyed off a
 * root we already discovered (so it queries `gitStatus` directly instead of
 * resolving a context path). Plain closure — instantiated once per root by
 * {@link useMultiSourceControl} so the hook count stays stable.
 */
function createRepoController(repoRoot: string, notify: () => void) {
  let summary: SourceControlSummary | null = null;
  let isLoading = false;
  let busyAction: SourceControlRemoteAction | null = null;
  let lastRemoteError: string | null = null;

  let requestId = 0;
  let inflight: Promise<void> | null = null;
  let inflightMode: SourceControlRefreshMode = "never";
  let lastFetchAt = 0;
  const autoFetchByRepo = new Map<string, number>();

  const buildSummary = (): SourceControlSummary => {
    const status = summary?.status ?? null;
    const repo: GitRepoInfo =
      summary?.repo ??
      ({
        repoRoot,
        branch: status?.branch ?? "",
        upstream: status?.upstream ?? null,
        isDetached: status?.isDetached ?? false,
      } satisfies GitRepoInfo);
    return {
      repo,
      status,
      changedCount: status?.changedFiles.length ?? 0,
      upstream: status?.upstream ?? repo.upstream ?? null,
      ahead: status?.ahead ?? 0,
      behind: status?.behind ?? 0,
      hasRepo: true,
      isLoading,
      localError: summary?.localError ?? null,
      busyAction,
      lastRemoteError,
      applyStatus,
      refresh,
      runRemoteAction,
    };
  };

  function applyStatus(
    updater: (
      status: NonNullable<SourceControlSummary["status"]>,
    ) => NonNullable<SourceControlSummary["status"]>,
  ): void {
    if (!summary?.status) return;
    const next = updater(summary.status);
    if (next === summary.status) return;
    summary = { ...summary, status: next } as SourceControlSummary;
    if (!disposed) notify();
  }

  async function doRefresh(remoteMode: SourceControlRefreshMode): Promise<void> {
    const id = ++requestId;
    isLoading = true;
    if (!disposed) notify();
    try {
      let status = await native.gitStatus(repoRoot);
      if (id !== requestId) return;

      const shouldAutoFetch =
        !!status.upstream &&
        remoteMode !== "never" &&
        (remoteMode === "always" ||
          Date.now() - (autoFetchByRepo.get(repoRoot) ?? 0) >=
            AUTO_FETCH_THROTTLE_MS);

      if (shouldAutoFetch) {
        try {
          await native.gitFetch(repoRoot);
          touchAutoFetch(autoFetchByRepo, repoRoot);
          lastRemoteError = null;
          if (id !== requestId) return;
          status = await native.gitStatus(repoRoot);
          if (id !== requestId) return;
        } catch (error) {
          lastRemoteError = normalizeError(error);
        }
      }

      summary = {
        repo: {
          repoRoot,
          branch: status.branch,
          upstream: status.upstream,
          isDetached: status.isDetached,
        },
        status,
        changedCount: status.changedFiles.length,
        upstream: status.upstream,
        ahead: status.ahead,
        behind: status.behind,
        hasRepo: true,
        isLoading: false,
        localError: null,
        busyAction,
        lastRemoteError,
        applyStatus,
        refresh,
        runRemoteAction,
      };
    } catch (error) {
      if (id !== requestId) return;
      summary = {
        ...buildSummary(),
        status: summary?.status ?? null,
        localError: normalizeError(error),
      };
    } finally {
      if (id === requestId) {
        isLoading = false;
        lastFetchAt = Date.now();
        if (!disposed) notify();
      }
    }
  }

  function refresh(options?: {
    remote?: SourceControlRefreshMode;
  }): Promise<void> {
    const remoteMode = options?.remote ?? "never";
    if (inflight) {
      const cur = inflightMode;
      const upgrade =
        (cur === "never" && remoteMode !== "never") ||
        (cur === "auto" && remoteMode === "always");
      if (!upgrade) return inflight;
    }
    inflightMode = remoteMode;
    const run = doRefresh(remoteMode).finally(() => {
      if (inflight === run) {
        inflight = null;
        inflightMode = "never";
      }
    });
    inflight = run;
    return run;
  }

  async function runRemoteAction(
    mode: SourceControlRemoteActionMode = "contextual",
  ): Promise<SourceControlRemoteActionResult> {
    const status = summary?.status ?? null;
    if (!status) return { ok: false, action: null, blocked: "no-repo" };
    if (!status.upstream) {
      return { ok: false, action: null, blocked: "missing-upstream" };
    }
    const action = mode === "contextual" ? getContextualAction(status) : mode;
    if (!action) return { ok: false, action: null, blocked: "diverged" };

    busyAction = action;
    if (!disposed) notify();
    try {
      if (action === "fetch") {
        await native.gitFetch(repoRoot);
        touchAutoFetch(autoFetchByRepo, repoRoot);
      } else if (action === "pull") {
        await native.gitFetch(repoRoot);
        touchAutoFetch(autoFetchByRepo, repoRoot);
        await native.gitPullFfOnly(repoRoot);
      } else {
        await native.gitPush(repoRoot);
      }
      lastRemoteError = null;
      await refresh({ remote: "never" });
      return { ok: true, action };
    } catch (error) {
      const message = normalizeError(error);
      lastRemoteError = message;
      await refresh({ remote: "never" }).catch(() => {});
      return { ok: false, action, error: message };
    } finally {
      busyAction = null;
      if (!disposed) notify();
    }
  }

  let disposed = false;

  return {
    get summary(): SourceControlSummary {
      return buildSummary();
    },
    get lastFetchAt(): number {
      return lastFetchAt;
    },
    refresh,
    dispose() {
      // Mark disposed so in-flight remote actions don't call notify() after
      // teardown. Native git ops themselves aren't cancellable; we just ignore
      // their callbacks once we know the controller is dead.
      disposed = true;
      requestId++;
      inflight = null;
    },
    get disposed(): boolean {
      return disposed;
    },
  };
}

type RepoController = ReturnType<typeof createRepoController>;

/**
 * Multi-repository source-control controller. When `enabled` is true it scans
 * beneath `explorerRoot` (depth `maxDepth`) for git repos and maintains an
 * independent per-repo {@link SourceControlSummary} for each, reusing the
 * single-repo logic. When `enabled` is false it falls back to the single-repo
 * `singleSummary` (today's behavior) so there are no regressions. The
 * single-repo `useSourceControl` that drives the rail badge / explorer
 * decorations stays untouched and is passed in as `singleSummary`.
 */
export function useMultiSourceControl(
  explorerRoot: string | null,
  enabled: boolean,
  maxDepth: number,
  hiddenRepositories: string[],
  singleSummary: SourceControlSummary,
): MultiSourceControl {
  const workspaceEnv = useWorkspaceEnvStore((s) => s.env);
  const workspaceKey = workspaceScopeKey(workspaceEnv);

  const [roots, setRoots] = useState<string[]>([]);
  const [isDiscovering, setIsDiscovering] = useState(false);
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  // Fix #2: true when discovery resolves to exactly the enclosing repo that the
  // single-repo `useSourceControl` already polls — we then defer to that summary
  // instead of running a second controller for the same root.
  const [dedupToSingle, setDedupToSingle] = useState(false);
  // Bump this tick whenever a controller notifies of new status. The repos memo
  // below depends on the tick VALUE (not the setter) so it re-reads controller
  // summaries on every notify — otherwise the panel stays stuck on the initial
  // status-less summaries ("Loading repository") until some other dep changes.
  const [renderTick, setRenderTick] = useState(0);
  const bump = useCallback(() => setRenderTick((v) => v + 1), []);

  const controllersRef = useRef(new Map<string, RepoController>());
  const discoverIdRef = useRef(0);

  const getController = useCallback(
    (root: string): RepoController => {
      const existing = controllersRef.current.get(root);
      if (existing) return existing;
      const created = createRepoController(root, bump);
      controllersRef.current.set(root, created);
      return created;
    },
    [bump],
  );

  const runDiscovery = useCallback(
    async (options?: { remote?: SourceControlRefreshMode }): Promise<void> => {
      if (!enabled || !explorerRoot) {
        setRoots([]);
        return;
      }
      const id = ++discoverIdRef.current;
      setIsDiscovering(true);
      setDiscoverError(null);
      try {
        const discovered = await native.gitDiscoverRepos(explorerRoot, maxDepth);
        if (id !== discoverIdRef.current) return;
        const nextRoots = discovered.map((r) => r.repoRoot);

        // Fix #2: when discovery yields exactly the single repo that the
        // single-repo `useSourceControl` is already polling, defer to that
        // summary (see the dedup return below) and keep NO controller for it,
        // so the common single-repo workspace never doubles the gitStatus /
        // gitFetch calls. `liveRoots` is the set we actually own controllers
        // for — empty in the dedup case.
        const singleRepoRoot = singleSummary.repo?.repoRoot ?? null;
        const dedup = nextRoots.length === 1 && nextRoots[0] === singleRepoRoot;
        const liveRoots = dedup ? [] : nextRoots;

        setDedupToSingle(dedup);
        setRoots(liveRoots);
        const live = new Set(liveRoots);
        for (const [root, controller] of controllersRef.current) {
          if (!live.has(root)) {
            controller.dispose();
            controllersRef.current.delete(root);
          }
        }
        // Fix #3: pass remote mode here so refresh() only calls runDiscovery()
        // once — no second loop over controllers.
        await Promise.all(
          liveRoots.map((root) =>
            getController(root)
              .refresh({ remote: options?.remote ?? "never" })
              .catch(() => {}),
          ),
        );
      } catch (error) {
        if (id !== discoverIdRef.current) return;
        setDiscoverError(normalizeError(error));
        // Fix #5: keep last-known-good roots; don't blank the panel on a
        // transient backend hiccup.
        // (setRoots intentionally omitted here)
      } finally {
        if (id === discoverIdRef.current) setIsDiscovering(false);
      }
    },
    [enabled, explorerRoot, getController, maxDepth, singleSummary.repo?.repoRoot],
  );

  // Re-discover when scope or settings change. Disabled mode tears down state.
  useEffect(() => {
    if (!enabled) {
      discoverIdRef.current++;
      for (const controller of controllersRef.current.values()) {
        controller.dispose();
      }
      controllersRef.current.clear();
      setRoots([]);
      setDedupToSingle(false);
      setDiscoverError(null);
      setIsDiscovering(false);
      return;
    }
    void runDiscovery();
  }, [enabled, runDiscovery, workspaceKey]);

  // Fix #3: refresh() delegates entirely to runDiscovery() which now accepts
  // the remote mode and passes it to each controller internally. No second
  // controller-refresh loop here — that was the source of double-refresh.
  const refresh = useCallback(
    (options?: { remote?: SourceControlRefreshMode }) => runDiscovery(options),
    [runDiscovery],
  );

  // Set of hidden roots from the persisted preference. Recomputed on every
  // change to `hiddenRepositories` (passed fresh from the store each render).
  const hiddenSet = useMemo(
    () => new Set(hiddenRepositories),
    [hiddenRepositories],
  );

  // Visibility handlers persist through the preference; they read the latest
  // `hiddenRepositories` arg via the closure deps so toggling re-renders.
  const setRepoHidden = useCallback(
    (repoRoot: string, hidden: boolean) => {
      const isHidden = hiddenRepositories.includes(repoRoot);
      if (hidden === isHidden) return;
      const next = hidden
        ? [...hiddenRepositories, repoRoot]
        : hiddenRepositories.filter((r) => r !== repoRoot);
      void setScmHiddenRepositories(next);
    },
    [hiddenRepositories],
  );

  const showAllRepos = useCallback(() => {
    const currentRootSet = new Set(roots);
    const next = hiddenRepositories.filter((r) => !currentRootSet.has(r));
    if (next.length === hiddenRepositories.length) return;
    void setScmHiddenRepositories(next);
  }, [hiddenRepositories, roots]);

  const hideAllRepos = useCallback(() => {
    const next = Array.from(new Set([...hiddenRepositories, ...roots]));
    if (next.length === hiddenRepositories.length) return;
    void setScmHiddenRepositories(next);
  }, [hiddenRepositories, roots]);

  const allRepos = useMemo<MultiSourceControlRepo[]>(() => {
    return roots.map((repoRoot) => ({
      repoRoot,
      summary: getController(repoRoot).summary,
    }));
    // renderTick re-runs this when any controller notifies of new status.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roots, getController, renderTick]);

  // Visibility filtering only applies in multi-repo mode (>1 discovered),
  // which is the only state where the visibility control is shown. With a sole
  // discovered repo there's no control to unhide it, so a stale hidden entry
  // from a prior multi-repo session must not strand it — always show it.
  const repos = useMemo<MultiSourceControlRepo[]>(
    () =>
      allRepos.length > 1
        ? allRepos.filter((r) => !hiddenSet.has(r.repoRoot))
        : allRepos,
    [allRepos, hiddenSet],
  );

  const changedCount = useMemo(
    () => repos.reduce((sum, r) => sum + r.summary.changedCount, 0),
    [repos],
  );

  // Fix #2: a single repo equal to the enclosing repo renders straight from
  // `singleSummary` (the hook already polling it) — no second controller, so
  // the badge count and panel section reflect real status without doubling IPC.
  if (dedupToSingle) {
    const single = singleSummary.hasRepo
      ? [
          {
            repoRoot: singleSummary.repo?.repoRoot ?? "",
            summary: singleSummary,
          },
        ]
      : [];
    return {
      active: true,
      allRepos: single,
      repos: single,
      isDiscovering,
      discoverError,
      changedCount: singleSummary.changedCount,
      scanRoot: explorerRoot,
      refresh,
      setRepoHidden,
      showAllRepos,
      hideAllRepos,
    };
  }

  // When detection is off, mirror the single-repo summary so callers can use a
  // uniform shape with zero behavior change.
  if (!enabled) {
    const single = singleSummary.hasRepo
      ? [{ repoRoot: singleSummary.repo?.repoRoot ?? "", summary: singleSummary }]
      : [];
    return {
      active: false,
      allRepos: single,
      repos: single,
      isDiscovering: false,
      discoverError: null,
      changedCount: singleSummary.changedCount,
      scanRoot: explorerRoot,
      refresh: (options) => singleSummary.refresh(options),
      setRepoHidden,
      showAllRepos,
      hideAllRepos,
    };
  }

  return {
    active: true,
    allRepos,
    repos,
    isDiscovering,
    discoverError,
    changedCount,
    scanRoot: explorerRoot,
    refresh,
    setRepoHidden,
    showAllRepos,
    hideAllRepos,
  };
}
