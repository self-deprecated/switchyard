// Which of this user's processes are Pis. Pi keeps no lock on a session and closes its file after each write (read in
// 1.12.0's session-manager.ts), and a running one can go to any session of any folder (`/resume`) without its process
// showing it. So a Pi that 10 & 2's extension hasn't registered may have any session open, and only when there's none is
// a session known to be closed. Not seen: a program with Pi's SDK built in, or a Pi in a container or another account.
import { basename, win32 } from "node:path";

const base = (path: string) => (path.includes("\\") ? win32.basename(path) : basename(path)).toLowerCase();
/**
 * Whether a command line is Pi's. It names its process `pi` (`pi-rpc` from its RPC entry), which takes the place of its
 * arguments on Linux and macOS (measured on 1.11.0); until then, and always on Windows, it's Node or Bun with Pi's script.
 */
export function isPi(args: string[]): boolean {
  const program = base(args[0] ?? "");
  if (/^pi(?:-rpc)?(?:\.exe)?$/.test(program)) return true;
  return /^(?:node|nodejs|bun)(?:\.exe)?$/.test(program) && args.slice(1).some((a) => /[\\/](?:pi-)?coding-agent[\\/](?:dist|src)[\\/]|[\\/]pi$/i.test(a));
}
