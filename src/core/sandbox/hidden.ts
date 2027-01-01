import { homedir } from "node:os";
import path from "node:path";

/** Where keys, passwords and browsers' data usually are, in the home folder. */
const HIDDEN = [
  ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".password-store", ".netrc", ".git-credentials", ".pypirc",
  ".bash_history", ".zsh_history", ".mozilla", ".thunderbird",
  ".config/gcloud", ".config/gh", ".config/google-chrome", ".config/chromium", ".config/BraveSoftware", ".config/microsoft-edge",
  ".local/share/keyrings", ".local/share/kwalletd",
  "Library/Keychains", "Library/Cookies", "Library/Mail", "Library/Messages", "Library/Safari",
  "Library/Application Support/Google/Chrome", "Library/Application Support/Firefox", "Library/Application Support/BraveSoftware",
];

export const hiddenPaths = (home = homedir()): string[] => HIDDEN.map((name) => path.join(home, ...name.split("/")));

/** In the project, but read or run by programs outside the sandbox: Git runs what its configuration says. */
export const KEPT = [".git", ".khula"];
