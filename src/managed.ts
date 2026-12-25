// The system file is read-only. Only a missing default file means a personal install.
import { readFileSync } from "node:fs";
import { originOf } from "./origin.ts";

export type Managed = { brain: string; orgName?: string; namespace?: string; requireKeychain?: boolean };
export const systemManagedPath = (platform = process.platform) => platform === "win32" ? "C:\\ProgramData\\10and2\\managed.json" : "/etc/10and2/managed.json";

export function loadManaged(env: NodeJS.ProcessEnv = process.env, platform = process.platform): Managed | null {
  const override = env.TENANDTWO_MANAGED_CONFIG;
  const path = override ?? systemManagedPath(platform);
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (e) {
    if (override === undefined && (e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`Cannot read managed configuration at ${path}.`);
  }
  const bad = (why: string) => new Error(`Managed configuration at ${path}: ${why}`);
  let raw;
  try { raw = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { throw bad("invalid JSON."); }
  const url = typeof raw?.brain === "string" ? URL.parse(raw.brain) : null;
  if (!url || url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
    throw bad("brain must be an HTTPS origin.");
  }
  if (/^10and2(-stg)?\.selfdep\.com\.?$/.test(url.hostname)) throw bad("The consumer service cannot be a managed brain.");
  if (raw.orgName !== undefined && (typeof raw.orgName !== "string" || !raw.orgName.trim() || /[\x00-\x1f\x7f]/.test(raw.orgName))) throw bad("Invalid orgName.");
  if (raw.namespace !== undefined && (typeof raw.namespace !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(raw.namespace) || raw.namespace === "brain")) throw bad("Invalid namespace.");
  if (raw.requireKeychain !== undefined && typeof raw.requireKeychain !== "boolean") throw bad("requireKeychain must be true or false.");
  return { ...raw, brain: url.origin };
}

// Pin one configuration for the lifetime of the CLI or service. A replacement must
// never switch namespaces midway through a credential write or an uninstall.
let current: Managed | null | undefined;
export function managed(env = process.env): Managed | null {
  if (env !== process.env) return loadManaged(env);
  if (current === undefined) current = loadManaged(env);
  return current;
}

export function requireOrigin(config: Managed, brain: string) {
  if (originOf(brain) !== config.brain) throw new Error(`Managed by ${config.orgName ?? config.brain}. Only ${config.brain} is allowed.`);
}
