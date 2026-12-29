// `switchyard install|uninstall|status`: the extensions some agents need before an open session of theirs can be reached.
// Each agent's own module knows where its extension goes, and never replaces or removes a file that isn't ours.
import { homedir } from "node:os";
import { join } from "node:path";
import { copilotExtensionStatus, installCopilotExtension, uninstallCopilotExtension } from "./copilot/extension.ts";
import { copilotDir } from "./copilot/source.ts";
import { cursorHookStatus, installCursorHook, uninstallCursorHook } from "./cursor/editor.ts";
import { managed } from "./managed.ts";
import { installOpenCodePlugin, openCodePluginStatus, uninstallOpenCodePlugin } from "./opencode/plugin.ts";
import { installPiExtension, piAgentDir, piExtensionStatus, uninstallPiExtension } from "./pi/extension.ts";
import { describe } from "./util.ts";

type Extension = { name: string; status(): string | Promise<string>; install(): unknown; uninstall(): unknown; after: string };

const cursorDir = () => join(homedir(), ".cursor");
const EXTENSIONS: Record<string, Extension> = {
  copilot: { name: "Copilot CLI", status: () => copilotExtensionStatus(copilotDir()).state, install: () => installCopilotExtension(copilotDir()),
    uninstall: () => uninstallCopilotExtension(copilotDir()), after: "Copilot's extensions are on. Restart Copilot CLI, and say yes if it asks to launch this one." },
  cursor: { name: "Cursor", status: () => cursorHookStatus(cursorDir()), install: () => installCursorHook(cursorDir()),
    uninstall: () => uninstallCursorHook(cursorDir()), after: "It sees the editor's chats from your next message in each. Restart Cursor in terminals that are open." },
  opencode: { name: "OpenCode", status: async () => { const s = await openCodePluginStatus(); return !s.installed ? "missing" : s.current ? "installed" : "outdated"; },
    install: () => installOpenCodePlugin(), uninstall: () => uninstallOpenCodePlugin(), after: "Restart OpenCode. Only version 1 uses it: version 2 needs no extension." },
  pi: { name: "Pi", status: () => piExtensionStatus(piAgentDir()).state, install: () => installPiExtension(piAgentDir()),
    uninstall: () => uninstallPiExtension(piAgentDir()), after: "Restart Pi." },
};
const SAID: Record<string, string> = { missing: "not installed", outdated: "installed, but another version: install it again to update it",
  off: "installed, but Copilot's extensions are off: install it again, or turn them on in Copilot", foreign: "not installed: another file is in its place" };

/** Runs one of the commands and gives its exit code, or null when `args` aren't one. */
export async function extensionCommand(args: string[], out: (line: string) => void, err: (line: string) => void): Promise<number | null> {
  const [command, ...agents] = args;
  if (command !== "install" && command !== "uninstall" && command !== "status") return null;
  const known = Object.keys(EXTENSIONS), unknown = agents.filter((a) => !known.includes(a));
  if (unknown.length || (command !== "status" && !agents.length)) {
    err(`usage: switchyard ${command} ${command === "status" ? "[agent]..." : "<agent>..."}\n${unknown.length ? `No extension for ${unknown.join(", ")}. ` : ""}The agents with one: ${known.join(", ")}.`);
    return 2;
  }
  if (command === "install" && managed()) { err("An organization manages this computer through 10 & 2, so Switchyard installs nothing by itself."); return 1; }
  let code = 0;
  for (const agent of new Set(agents.length ? agents : known)) {
    const e = EXTENSIONS[agent]!;
    try {
      if (command === "install") { await e.install(); out(`${e.name}: installed. ${e.after}`); continue; }
      if (command === "uninstall") await e.uninstall();
      const state = await e.status();
      out(`${e.name}: ${SAID[state] ?? state}`);
    } catch (x) { err(`${e.name}: ${describe(x)}`); code = 1; }
  }
  return code;
}
