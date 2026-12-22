import { chmodSync, cpSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { VERSION } from "../src/version.ts";

if (VERSION !== JSON.parse(readFileSync("package.json", "utf8")).version) throw new Error("Update src/version.ts");
rmSync("dist", { recursive: true, force: true });
execFileSync(process.execPath, ["node_modules/typescript/bin/tsc"], { stdio: "inherit" });
// TypeScript rewrites relative runtime imports but leaves the declaration specifiers alone.
for (const name of readdirSync("dist", { recursive: true })) {
  if (!name.endsWith(".d.ts")) continue;
  const file = "dist/" + name;
  writeFileSync(file, readFileSync(file, "utf8").replace(/"(\.\.?\/[^"]+)\.ts"/g, '"$1.js"'));
}
cpSync("src/win32/folder.node", "dist/win32/folder.node");
chmodSync("dist/cli.js", 0o755);
