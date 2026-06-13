import { invoke } from "@tauri-apps/api/core";

export type LaunchKind = "file" | "dir";
export interface LaunchTarget {
  path: string;
  kind: LaunchKind;
}

let cachedDir: string | undefined;
let cachedTarget: LaunchTarget | undefined;

function normalize(p: string): string {
  return p.replace(/\\/g, "/");
}

function parentDir(p: string): string {
  const norm = normalize(p).replace(/\/+$/, "");
  const idx = norm.lastIndexOf("/");
  return idx > 0 ? norm.slice(0, idx) : norm;
}

export async function initLaunchDir(): Promise<void> {
  // `get_launch_target` drains the launch state on first read so HMR / re-mounts
  // can't replay it. For a file arg we seed the terminal at its parent dir.
  const target = await invoke<LaunchTarget | null>("get_launch_target").catch(
    () => null,
  );
  if (target) {
    cachedTarget = { path: normalize(target.path), kind: target.kind };
    cachedDir =
      target.kind === "dir" ? cachedTarget.path : parentDir(cachedTarget.path);
    return;
  }
  const dir = await invoke<string>("workspace_current_dir").catch(() => null);
  cachedDir = dir ? normalize(dir) : undefined;
}

export function getLaunchDir(): string | undefined {
  return cachedDir;
}

export function getLaunchTarget(): LaunchTarget | undefined {
  return cachedTarget;
}
