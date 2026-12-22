// The built connector and the source tree both keep the helper in win32/ beside this module.
import { createRequire } from "node:module";

// An ordinary directory returns "", a traversable junction returns its target as
// spelled by readlink, and anything else needs Node's full checks.
type Inspect = (path: string) => string | undefined;
let loaded: Inspect | null | undefined;

/** One synchronous allowlist pass. Only the function is shared between passes. */
export function windowsFolders() {
  if (process.platform !== "win32" || process.arch !== "x64" || process.versions.bun || process.permission) return;
  if (loaded === undefined) {
    try {
      const fn = createRequire(import.meta.url)("./win32/folder.node");
      loaded = typeof fn === "function" ? fn as Inspect : null;
    } catch { loaded = null; } // Includes --no-addons and hosts without Node-API.
  }
  if (!loaded) return;
  const inspect = loaded;
  const drives = new Map<string, boolean>();
  const supports = (path: string) => {
    // Leave network paths, streams, namespace prefixes, odd spellings and long paths to Node.
    if (path.length >= 500 || !/^[a-z]:\\/i.test(path) || !path.isWellFormed() ||
        /[\u0000-\u001f:"<>|?*]|[. ](?:\\|$)/.test(path.slice(2))) return false;
    const root = path.slice(0, 3);
    let ok = drives.get(root);
    if (ok === undefined) {
      ok = inspect(root) === ""; // The helper checks for a local fixed NTFS drive.
      drives.set(root, ok);
    }
    return ok;
  };
  return { inspect, supports };
}
