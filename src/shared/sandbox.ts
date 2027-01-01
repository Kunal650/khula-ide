import type { PermissionRequest } from "./protocol.ts";

type Place = NonNullable<Extract<PermissionRequest, { kind: "command" }>["sandbox"]>;

/** Where a command runs, for the person who decides about it. */
export function sandboxText(place: Place): string {
  if (place === "outside") return "This runs outside the sandbox, with all your rights.";
  const can = ["read your files", ...(place.network ? ["use the network"] : [])];
  return `In the sandbox: it can change only this project and temporary files. ${
    place.hidesSecrets ? `${place.network ? "It can use the network. " : "It has no network. "}The usual places of keys are hidden.` : `It can still ${can.join(" and ")}.`}`;
}
