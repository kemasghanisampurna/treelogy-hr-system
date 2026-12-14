/**
 * "Pasang aplikasi": one button for every phone. Where the browser has its own
 * install dialog (Android Chrome/Edge/Samsung once it offers it) the tap opens
 * that; everywhere else (iPhone, Firefox, before Chrome offers it) it opens the
 * step-by-step guide. Hidden once the app is installed and running as one.
 */
import { useState } from "react";
import { Download } from "lucide-react";
import { InstallGuideSheet } from "@/components/pwa/install-guide";
import { Button, type ButtonProps } from "@/components/ui/button";
import { useInstall, type InstallState } from "@/lib/pwa-install";

/** The install action plus the sheet it may open: render `sheet` once. */
export function useInstallAction(): {
  state: InstallState;
  install: () => Promise<void>;
  sheet: React.ReactNode;
} {
  const state = useInstall();
  const [guide, setGuide] = useState(false);

  async function install() {
    if (state.canPrompt) {
      const outcome = await state.prompt();
      if (outcome !== "unavailable") return;
    }
    setGuide(true);
  }

  const sheet = state.ready ? (
    <InstallGuideSheet
      open={guide}
      onClose={() => setGuide(false)}
      platform={state.platform}
      browser={state.browser}
    />
  ) : null;
  return { state, install, sheet };
}

export function InstallButton({
  label = "Pasang aplikasi",
  showOnDesktop = false,
  ...props
}: Omit<ButtonProps, "onClick"> & { label?: string; showOnDesktop?: boolean }) {
  const { state, install, sheet } = useInstallAction();
  if (!state.ready || state.installed) return null;
  if (state.platform === "desktop" && !state.canPrompt && !showOnDesktop) return null;
  return (
    <>
      <Button type="button" onClick={install} {...props}>
        <Download className="h-4 w-4" />
        {label}
      </Button>
      {sheet}
    </>
  );
}
