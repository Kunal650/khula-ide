/** Added by the desktop app's preload script; absent in a browser. */
interface Window {
  khulaDesktop?: {
    pickFolder?: () => Promise<string | null | undefined>;
    notify?: (occasion: "approval" | "finished") => Promise<void>;
  };
}
