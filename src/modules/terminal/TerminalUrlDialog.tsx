import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  setTerminalLinkUrlTarget,
  type TerminalLinkUrlTarget,
} from "@/modules/settings/store";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useState } from "react";
import { useTerminalLinks } from "./lib/linkActions";

export function TerminalUrlDialog() {
  const urlPrompt = useTerminalLinks((s) => s.urlPrompt);
  const dismissUrl = useTerminalLinks((s) => s.dismissUrl);
  const [dontAskAgain, setDontAskAgain] = useState(false);

  const url = urlPrompt?.url ?? "";

  function choose(target: Exclude<TerminalLinkUrlTarget, "ask">): void {
    if (dontAskAgain) void setTerminalLinkUrlTarget(target);
    if (target === "preview") {
      useTerminalLinks.getState().openPreview?.(url);
    } else {
      void openUrl(url).catch(console.error);
    }
    setDontAskAgain(false);
    dismissUrl();
  }

  return (
    <Dialog
      open={urlPrompt != null}
      onOpenChange={(open) => {
        if (!open) {
          setDontAskAgain(false);
          dismissUrl();
        }
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Open link</DialogTitle>
          <DialogDescription className="truncate" title={url}>
            {url}
          </DialogDescription>
        </DialogHeader>
        <label
          htmlFor="terminal-url-dont-ask"
          className="flex items-center gap-2 text-sm text-muted-foreground"
        >
          <Checkbox
            id="terminal-url-dont-ask"
            checked={dontAskAgain}
            onCheckedChange={(v) => setDontAskAgain(v === true)}
          />
          Don't ask again
        </label>
        <DialogFooter>
          <Button variant="secondary" onClick={() => choose("browser")}>
            Open in browser
          </Button>
          <Button onClick={() => choose("preview")}>
            Open in Terax preview
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
