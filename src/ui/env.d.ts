/** Added by the desktop app's preload script; absent in a browser. */
interface Window {
  khulaDesktop?: {
    pickFolder?: () => Promise<string | null | undefined>;
    notify?: (occasion: "approval" | "finished") => Promise<void>;
    version?: () => Promise<string>;
    checkUpdate?: () => Promise<{ current: string; next: { version: string; page: string; megabytes: number | null } | null }>;
    installUpdate?: () => Promise<string>;
  };
}
