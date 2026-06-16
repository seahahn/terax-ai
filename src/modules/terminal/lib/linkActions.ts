import { usePreferencesStore } from "@/modules/settings/preferences";
import { openUrl } from "@tauri-apps/plugin-opener";
import { create } from "zustand";

type LinkHandlers = {
  openPath: (absPath: string, line: number | null, isDir: boolean) => void;
  openPreview: (url: string) => void;
};

type State = {
  openPath:
    | ((absPath: string, line: number | null, isDir: boolean) => void)
    | null;
  openPreview: ((url: string) => void) | null;
  /** App registers the real handlers once it has the editor/preview APIs. */
  setHandlers: (h: LinkHandlers) => void;
  /** When non-null, the URL chooser dialog is shown. */
  urlPrompt: { url: string } | null;
  /**
   * Route a URL according to the persisted preference: "preview" opens a
   * Terax preview tab, "browser" opens the system default browser, "ask"
   * surfaces the chooser dialog.
   */
  requestUrl: (url: string) => void;
  dismissUrl: () => void;
  /** Open a path immediately via the registered handler (no preference gate). */
  openPathNow: (absPath: string, line: number | null, isDir: boolean) => void;
};

export const useTerminalLinks = create<State>((set, get) => ({
  openPath: null,
  openPreview: null,
  setHandlers: (h) => set({ openPath: h.openPath, openPreview: h.openPreview }),
  urlPrompt: null,
  requestUrl: (url) => {
    const target = usePreferencesStore.getState().terminalLinkUrlTarget;
    if (target === "preview") {
      get().openPreview?.(url);
      return;
    }
    if (target === "browser") {
      void openUrl(url).catch(console.error);
      return;
    }
    set({ urlPrompt: { url } });
  },
  dismissUrl: () => set({ urlPrompt: null }),
  openPathNow: (absPath, line, isDir) => {
    get().openPath?.(absPath, line, isDir);
  },
}));
