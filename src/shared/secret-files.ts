/**
 * Files that usually hold passwords or keys. The agent asks before it reads
 * one, in every mode, because what it reads goes to the model server.
 *
 * This goes by the name, so it is a guard rail and not proof: a password in
 * main.ts is not noticed. It errs on the side of asking.
 */

/** Everything in these folders. */
const FOLDERS = new Set([".ssh", ".aws", ".gnupg", ".azure", ".kube", "gcloud"]);

const NAMES = new Set([
  ".envrc", ".netrc", "_netrc", ".npmrc", ".yarnrc.yml", ".pypirc", ".pgpass", "pgpass.conf", ".my.cnf",
  ".git-credentials", ".dockercfg", ".htpasswd", ".vault-token", ".terraformrc", "terraform.rc", ".s3cfg", ".boto",
  "credentials", "secrets", "master.key", "kubeconfig", ".vault_pass", ".bash_history", ".zsh_history",
]);

const PATTERNS = [
  /^\.env([._-]|$)/, // .env, .env.local, .env-production
  /\.env$/, // prod.env
  /^id_[a-z0-9_-]+$/, // id_ed25519, but not id_ed25519.pub
  /\.(pem|key|p12|pfx|p8|pkcs12|jks|keystore|bks|ppk|kdbx?|ovpn|tfvars|tfstate|agekey|mobileprovision)$/,
  /\.(tfvars\.json|tfstate\.backup)$/,
  /^(.*[._-])?(credentials?|secrets?|passwords?|passwd)\.(json|ya?ml|toml|ini|cfg|conf|xml|txt|csv|properties|env)$/,
  /^(client[_-]secret|service[_-]?account).*\.json$/,
];

/** Made to be shared, with the names of the settings and no values. */
const EXAMPLE = /^\.env[._-](example|sample|template|dist|defaults?|schema)$|^(example|sample|template)\.env$/;

/** The spellings that a file system may take for the same name. */
function plain(name: string): string {
  return name
    .normalize("NFKC")
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, "")
    .replace(/:.*$/, "")
    .replace(/[. ]+$/, "")
    .toLowerCase();
}

export function isSecretFile(path: string): boolean {
  const parts = path.split(/[\\/]/).filter((part) => part !== "").map(plain);
  const name = parts.at(-1) ?? "";
  if (parts.slice(0, -1).some((part) => FOLDERS.has(part))) return !name.endsWith(".pub");
  // The address of a remote may hold a password.
  if (name === "config" && parts.at(-2) === ".git") return true;
  if (name === "config.json" && parts.at(-2) === ".docker") return true;
  if (EXAMPLE.test(name)) return false;
  return NAMES.has(name) || PATTERNS.some((pattern) => pattern.test(name));
}

/** For a private key under a name that says nothing. */
export const holdsPrivateKey = (content: string): boolean => /-----BEGIN [A-Z0-9 ]*PRIVATE KEY/.test(content);
