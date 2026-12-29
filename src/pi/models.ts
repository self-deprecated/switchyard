// The models new work can start on, as Pi itself lists those it has a sign-in or key for: asked of a Pi with no session
// (`--mode rpc --no-session`), which saves nothing and calls no model (measured on 1.11.0, half a second).
import type { ChildProcess } from "node:child_process";
import type { CodingModel } from "../contract.ts";
import { spawnCommand } from "../command.ts";
import { startable } from "./turn.ts";

/** Pi's models as `provider/id`, which its `--model` takes; the one it would use by itself first. `signal` stops it; `started` is given its process. */
export function piModels([command, ...prefix]: [string, ...string[]], cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal, started: (child: ChildProcess) => void): Promise<CodingModel[]> {
  return new Promise((resolve, reject) => {
    if (!startable(command, env)) return reject(new Error("pi isn't on PATH"));
    // Offline: the list as Pi last had it, with no look for updates.
    const child = spawnCommand(command, [...prefix, "--mode", "rpc", "--no-session"], { cwd, stdio: ["pipe", "pipe", "ignore"], env: { ...env, PI_OFFLINE: "1" } });
    started(child);
    const stop = () => { child.kill(); reject(new Error("it didn't answer in time")); };
    if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
    let text = "", current = "";
    child.on("error", reject);
    child.on("close", () => { signal.removeEventListener("abort", stop); reject(new Error("it ended without listing them")); });
    child.stdin!.on("error", () => {});
    child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      const lines = (text += chunk).split("\n");
      text = lines.pop()!;
      for (const line of lines) {
        let r: any;
        try { r = JSON.parse(line); } catch { continue; }
        if (r?.type !== "response") continue;
        if (r.id === "state") current = `${r.data?.model?.provider}/${r.data?.model?.id}`;
        if (r.id !== "models") continue;
        child.stdin!.end();
        if (!Array.isArray(r.data?.models)) return reject(new Error("it can't list them"));
        const found = r.data.models.filter((m: any) => typeof m?.provider === "string" && typeof m.id === "string")
          .map((m: any): CodingModel => ({ id: `${m.provider}/${m.id}`, name: typeof m.name === "string" && m.name.trim() ? m.name : m.id, provider: m.provider }))
          .sort((a: CodingModel, b: CodingModel) => Number(b.id === current) - Number(a.id === current));
        const seen = new Set<string>();
        resolve(found.filter((m: CodingModel) => { const key = `${m.provider}\n${m.name}`; return !seen.has(key) && seen.add(key); }));
      }
    });
    child.stdin!.write('{"id":"state","type":"get_state"}\n{"id":"models","type":"get_available_models"}\n');
  });
}
