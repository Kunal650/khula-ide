const REMOVED = new Set(["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]);

/**
 * Environment for terminals, Git and agent commands. The provider keys and
 * everything of Khula's own stay out. The server token is never in an
 * environment variable to begin with.
 */
export function childEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    // Windows treats names as case-insensitive.
    const upper = name.toUpperCase();
    if (!REMOVED.has(upper) && !upper.startsWith("KHULA_")) env[name] = value;
  }
  return env;
}
