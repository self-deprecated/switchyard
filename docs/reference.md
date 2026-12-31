# Reference

[Back to the README](../README.md)

- [The command](#the-command)
- [Policy](#policy)
- [From Node.js](#from-nodejs)

## The command

`switchyard <policy file> <state folder>` reads one JSON request on stdin and writes one JSON result on stdout. Both paths have
to be absolute. The state folder is private to one tool: it's how a repeated send is recognised.

```sh
policy="$HOME/.config/switchyard/agents.json"
state="$HOME/.local/state/switchyard"
echo '{"version":1,"agent":"codex","action":"list"}' | switchyard "$policy" "$state"
```

```json
{"ok":true,"sessions":[{"id":"codex:abc","title":"Fix the login test","group":"studio","status":"completed","updatedAt":"2026-12-26T09:30:00.000Z"}]}
```

Use an `id` exactly as `list` gave it:

```sh
echo '{"version":1,"agent":"codex","action":"read","id":"codex:abc"}' | switchyard "$policy" "$state"
echo '{"version":1,"agent":"codex","action":"send","id":"codex:abc","message":"Now run the whole suite.","key":"suite-1"}' | switchyard "$policy" "$state"
```

`agent` is one of `claude`, `codex`, `copilot`, `vscode`, `cursor`, `gemini`, `antigravity`, `opencode`, `pi` or `t3`.

| Action | Also takes | Result when `ok` is true |
| --- | --- | --- |
| `list` | | `sessions`: each one's `id`, `title`, `group` (its project), `status` and `updatedAt` |
| `read` | `id` | `report`: `text` (the last finished reply), `progress` (the latest note while it's running) and `question` (what it's asking). While `answer` can answer that, `questionId` too, and `choices` if it has options |
| `send` | `id`, `message`, `key` | nothing more: the session took the message |
| `answer` | `id`, `questionId`, `message`, `key` | nothing more: the session took the answer |

`status` is `running`, `waiting`, `completed`, `failed`, `cancelled` or `idle`.

When `ok` is false, `code` says why:

| Code | Meaning |
| --- | --- |
| `disabled` | The policy doesn't turn this agent on |
| `unavailable` | The agent can't be reached, or the session isn't there or isn't in an allowed project |
| `waiting` | The session is waiting on a question, which takes an `answer`, or on an approval, which you give in the agent |
| `answered` | The session isn't asking that question now. Nothing was sent |
| `refused` | The policy or the agent doesn't allow this message now. See [what each agent needs](agents.md) |
| `managed` | An organization manages this computer through [10 & 2](https://10and2.app), so standalone requests are off |

A request or policy that can't be used gives no result: the CLI says what's wrong on stderr and exits with 1 (2 for wrong
arguments).

### Answering a question

When an agent stops to ask you something, `read` gives the question's `questionId` and, if it has options, its `choices`:

```json
{"ok":true,"report":{"text":"","progress":null,"question":"Which database? Options: Postgres / SQLite.","questionId":"q-123","choices":["Postgres","SQLite"]}}
```

Send one of the choices, or your own words where the agent takes them:

```sh
echo '{"version":1,"agent":"codex","action":"answer","id":"codex:abc","questionId":"q-123","message":"Postgres","key":"db-1"}' | switchyard "$policy" "$state"
```

It answers that question or nothing. The policy has to say `"answer": true`. Permissions, such as whether a command may run,
are never answered: `read` gives no `questionId` for those.

### Sending safely

Give each new message its own `key`: 1 to 128 letters, digits, underscores or dashes, unique per agent. To retry, repeat
the same key, `id` and message.

Only `ok: true` confirms the session took the message. `unknown: true` means it may have. Check the session before
sending again with a new key.

### Extensions

```sh
switchyard install <agent>...     # add it, or update it
switchyard uninstall <agent>...   # remove it
switchyard status                 # say which are installed
```

The agents with one are `copilot`, `cursor`, `opencode` and `pi`. [What each is for](agents.md).

## Policy

| Setting | Values | Default |
| --- | --- | --- |
| `agents` | For each agent, `true`, `false`, or an object that narrows the settings below for it | all off |
| `projects` | A list of absolute folders, or `"*"` for all | none |
| `actions` | `["follow_up"]` to allow `send` | read only |
| `move` | Whether a T3 Code thread may be moved to another computer, with its code. Not something the command does | `false` |
| `answer` | Whether `answer` may answer an agent's questions. In some agents that includes a question that lets a plan go ahead | `false` |
| `steer` | Whether a message may go to a session that's open or running | `true` |
| `maxRuntimeMode` | The most access a turn may run with: `approval-required`, `auto-accept-edits`, `auto` or `full-access` | `approval-required` |

`maxRuntimeMode` limits what Switchyard starts. A session you opened yourself keeps the access you gave it there. For
Codex, Copilot CLI, Antigravity, OpenCode 2 and Cursor's terminal chats, Switchyard refuses a message to one it can tell has
more, or holds that message to the limit. For the others, set `steer` to `false` to keep messages out of open sessions.

This lets Codex take messages and leaves Claude Code read-only:

```json
{
  "agents": { "codex": true, "claude": { "actions": [] } },
  "projects": ["/home/me/projects/studio"],
  "actions": ["follow_up"]
}
```

## From Node.js

```sh
npm install @self-deprecated/switchyard
```

```ts
import { request } from "@self-deprecated/switchyard";

const policy = "/home/me/.config/switchyard/agents.json";
const state = "/home/me/.local/state/my-app";

const result = await request({ version: 1, agent: "codex", action: "list" }, policy, state);
if (!result.ok) console.error(result.code);
else if ("sessions" in result) console.log(result.sessions);
```

`request` follows the same policy and gives the same results as the CLI. It throws a `RequestError` when the request or
policy file can't be used.

**Overlapping calls.** Use a separate state directory per app. In one process, calls for the same agent and state
directory run one at a time in the order they were made, and different agents run side by side. If a call runs for over a
minute, those waiting behind it fail having done nothing. Worker threads and other processes wait up to a second for
their turn, then fail.

**Long-running hosts.** `createAdapters` exposes the full adapter interface, with more than the four actions above. The
host owns the policy, ledger, hooks and lifecycle: call `start()`, and when done close `adapter`, then the ledger.
`start()` doesn't wait for a closed T3 Code: its threads show up when it opens, told to `adapter.watch`, and until then
`adapter.allLoaded` is false. T3 Code's IDs have no prefix here.

**More of T3 Code.** `ManageAction` is what only T3 Code does with a thread: its waiting messages (`queued` lists them),
its model, name, pin and group, a copy (`fork`), undoing an archive, and `move`, to another computer T3 Code is linked
to (`moveTargets`; T3 Code 0.1.18 on). A move sends code and uncommitted files off this computer, so it goes only where
the policy says `"move": true`. The others go with the action they're like: a queue or model with `follow_up`, a copy
with `start_work`; `queue_send_now`, and `queue_edit` while the thread runs, also need `steer`. A copy or a move of a
thread that runs with more access than `maxRuntimeMode` is refused, as a copy keeps that access and a moved thread's
agent starts at once. `tasks` lists T3 Code's own scheduled tasks, and `setTask` turns one on or off or runs it: with
`start_work`, within `maxRuntimeMode`, and on only where `rules` is `start`. An organization's list allows each of these
by its name (`set_task` for the tasks). T3 Code carries at most 50 MiB of unpushed work in a move, and one it can't make
says so in `moved` some time later. A move or a send now whose outcome was lost is never sent again (`Local.retrySafe`):
the row, or the queue, says what came of it. A row's `moved` says how a move went, and `pullRequests` what T3 Code last
saw of the ones it links.

**Files with a message.** T3 Code takes files with a message, an answer or new work: name them in the action's `attachments`,
and give their bytes with `createAdapters`' `attachment` option. Any other agent refuses the whole message. The command and
`request` don't send files.

Subpath imports, such as `@self-deprecated/switchyard/pi/extension`, can change between minor versions.

**Extensions from code:**

```js
import { homedir } from "node:os";
import { join } from "node:path";
import { installCursorHook } from "@self-deprecated/switchyard";
import { installCopilotExtension } from "@self-deprecated/switchyard/copilot/extension";
import { copilotDir } from "@self-deprecated/switchyard/copilot/source";
import { installOpenCodePlugin } from "@self-deprecated/switchyard/opencode/plugin";
import { installPiExtension, piAgentDir } from "@self-deprecated/switchyard/pi/extension";

installPiExtension(piAgentDir());
installCopilotExtension(copilotDir()); // also turns on Copilot CLI's extensions
await installOpenCodePlugin();
installCursorHook(join(homedir(), ".cursor")); // chats in the Cursor editor
```

Each has a matching `uninstall` function.
