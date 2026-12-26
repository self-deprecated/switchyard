# Switchyard

A local Node.js SDK and CLI for Antigravity CLI, Claude Code, Codex, Copilot CLI, Cursor, Gemini CLI,
OpenCode, Pi, T3 Code and GitHub Copilot in VS Code. It uses the coding tools installed under the current user.
No hosted service or 10 & 2 account is required.

## Try it locally

Use Node 24 for development. The built package runs on Node 22.13 or newer.

```sh
npm ci
npm run check
npm pack
npm install -g ./self-deprecated-switchyard-0.2.2.tgz
```

Create a private policy at `~/.config/switchyard/agents.json`. Use absolute project
paths. Only enable agents and projects that the calling application should see.

```json
{"agents":{"codex":true,"t3":true},"projects":["/home/me/projects/studio"],"actions":["follow_up"],"maxRuntimeMode":"approval-required"}
```

The executable accepts one JSON request on stdin and returns one receipt on stdout.
Pass absolute paths to the policy and a private state directory. Use a separate state
directory per app. One process at a time can make requests to an agent in a
directory. Another waits up to a second for its turn, then fails.

```sh
policy="$HOME/.config/switchyard/agents.json"
state="$HOME/.local/state/switchyard"
echo '{"version":1,"agent":"codex","action":"list"}' | switchyard "$policy" "$state"
echo '{"version":1,"agent":"codex","action":"read","id":"codex:abc"}' | switchyard "$policy" "$state"
echo '{"version":1,"agent":"codex","action":"send","id":"codex:abc","message":"Please review this draft.","key":"draft-13"}' | switchyard "$policy" "$state"
```

Use the exact ID returned by list. The sender may supply a `source` of `Slipway`,
`Approve AL` or `Switchyard` for Claude inbox attribution. Treat session titles, replies,
state files and policy paths as private. Never expose this interface directly to a network.

## SDK

Install the same tarball in the consuming project with `npm install ./self-deprecated-switchyard-0.2.2.tgz`.

```ts
import { request, shortfall } from "@self-deprecated/switchyard";

const result = await request({ version: 1, agent: "t3", action: "list" }, policy, state);
if ("sessions" in result) console.log(result.sessions);
console.log(shortfall("t3", "0.0.45"));
```

Calls may overlap. In one process, those for the same agent and state directory run one
at a time in the order they were made, and different agents run side by side. The same
list or read asked for again while one is waiting shares its answer. If a call runs for
over a minute, those waiting behind it fail having done nothing, as do new ones until it
ends. Worker threads and other processes aren't in this queue. They wait up to a second,
as above.

`request` and the CLI use the same policy and ledger. Omitted agents are disabled,
projects default to none and actions default to read-only. Pending questions and
approvals block sends. Managed 10 & 2 installations require the full connector.
While T3 Code is closed the answer is `unavailable`, after about a second. One that is starting gets 40 seconds.
Calls to T3 Code from one process share a session. It is kept in memory only, and revoked a minute after the last
call or when the process ends.
Keep the same key, ID and message on retries. Only `ok: true` confirms acceptance.
An uncertain dispatch stays uncertain. Check the session before trying a new key.
Keys must be unique per agent and contain 1–128 letters, digits, underscores or dashes.

For persistent, trusted hosts, `createAdapters` exposes the full adapter interface.
It includes operations beyond the three standalone actions. The host owns the policy,
ledger, hook setup and lifecycle. Call `start()`, close `adapter` and finally close
the ledger. `start()` does not wait for a closed T3 Code: its threads show up when it opens,
told to `adapter.watch`, and until then `adapter.allLoaded` is false. The full interface preserves historical unprefixed T3 IDs.
Subpath exports are for connector integration and can change between minor versions.

## Compatibility

`MINIMUM` and `shortfall` describe measured per-feature version floors. An unknown
version cannot establish compatibility. T3 requires orchestration protocol 2 and
a compatible local CLI. Standalone requests prefer `t3-running` when available. Set `T3_CLI` to the executable matching the running server
and, if needed, `T3_URL` to its local origin. Some live sessions require the matching
Pi or Copilot extension or OpenCode plugin. Chats in the Cursor editor
need the hook in `extensions/cursor` (`installCursorHook`), which keeps a private
log of them under `~/.cursor/10and2`. The compatible extensions ship under
their existing 10and2 filenames to avoid installing two competing listeners.
Switchyard does not install hooks or extensions automatically.

MIT © 2026 Self-Deprecated ApS.
