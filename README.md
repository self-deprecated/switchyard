<img src="https://raw.githubusercontent.com/self-deprecated/switchyard/main/assets/logo.png" alt="" width="128">

# Switchyard

Read and message the coding agent sessions on your computer, from one CLI and Node.js SDK.

Each coding agent keeps its sessions in its own format and takes messages in its own way. Switchyard
gives them one interface: list the sessions, read the latest reply, and send a follow-up. Use it to build a dashboard,
a review tool or a script that works with whichever agent you run.

- **Works with** Claude Code, Codex, Copilot CLI, GitHub Copilot in VS Code, Cursor, Gemini CLI, Antigravity CLI,
  OpenCode, Pi and T3 Code.
- **Local.** It uses the agents already installed under your user. There's no hosted service or account.
- **Closed by default.** A policy file says which agents and projects a caller can see, and whether it can send.
- **Careful with sends.** A repeated request with the same key isn't delivered twice, and a session that's waiting on a
  question or approval takes no message.

Runs on Linux, macOS and Windows with Node 22.13 or newer.

## Quick start

```sh
npm install -g @self-deprecated/switchyard
```

Create a policy at `~/.config/switchyard/agents.json`, with the agents you use and the absolute path of a project:

```json
{
  "agents": { "codex": true, "claude": true },
  "projects": ["/home/me/projects/studio"],
  "actions": ["follow_up"]
}
```

The command takes the policy and a private state directory, both as absolute paths. It reads one JSON request on stdin
and writes one JSON result on stdout.

```sh
policy="$HOME/.config/switchyard/agents.json"
state="$HOME/.local/state/switchyard"
echo '{"version":1,"agent":"codex","action":"list"}' | switchyard "$policy" "$state"
```

```json
{"ok":true,"sessions":[{"id":"codex:abc","title":"Fix the login test","group":"studio","status":"completed","updatedAt":"2026-12-26T09:30:00.000Z"}]}
```

Use an `id` exactly as `list` gave it to read the latest reply, or to send a follow-up:

```sh
echo '{"version":1,"agent":"codex","action":"read","id":"codex:abc"}' | switchyard "$policy" "$state"
echo '{"version":1,"agent":"codex","action":"send","id":"codex:abc","message":"Now run the whole suite.","key":"suite-1"}' | switchyard "$policy" "$state"
```

If the list is empty, check that the session's folder is inside one of the policy's `projects`.

## Requests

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
| `refused` | The policy or the agent doesn't allow this message now. See [what each agent needs](#what-each-agent-needs) |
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

## Policy

| Setting | Values | Default |
| --- | --- | --- |
| `agents` | For each agent, `true`, `false`, or an object that narrows the settings below for it | all off |
| `projects` | A list of absolute folders, or `"*"` for all | none |
| `actions` | `["follow_up"]` to allow `send` | read only |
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

## What works with each agent

✓ works · ◐ works with a limit, listed below · ✗ not yet

| | T3 Code | Codex | Claude Code | VS Code | OpenCode | Copilot CLI | Pi | Cursor | Antigravity | Gemini CLI |
| --- | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: |
| **Reading** | | | | | | | | | | |
| List sessions, read replies | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| See its question | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ◐ | ✗ | ✓ | ✗ |
| Tell a question from a permission | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ◐ | ✗ | ✓ | ✗ |
| Test, build and lint results | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✗ | ✓ | ✗ |
| When you last typed | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ◐ | ✓ | ✗ |
| **Sending** | | | | | | | | | | |
| Message an open, idle session | ✓ | ✓ | ✓ | ✓ | ◐ | ◐ | ◐ | ◐ | ◐ | ✗ |
| Message it while it's working | ◐ | ◐ | ✓ | ✓ | ◐ | ◐ | ◐ | ◐ | ◐ | ✗ |
| Continue a closed session | ◐ | ✓ | ✓ | ◐ | ✓ | ✓ | ◐ | ◐ | ✓ | ✓ |
| Answer its question | ✓ | ◐ | ✓ | ✓ | ◐ | ◐ | ◐ | ✗ | ◐ | ✗ |
| **Control** | | | | | | | | | | |
| Stop a run | ✓ | ◐ | ◐ | ✓ | ◐ | ◐ | ◐ | ◐ | ◐ | ◐ |
| Start new work | ✓ | ✓ | ✓ | ◐ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Pick the model | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Start in plan mode | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✗ | ✓ | ✓ | ✓ |
| Hold risky commands for your OK | ◐ | ✗ | ◐ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ |
| Mark as read | ✓ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ |
| Token usage and limits | ✓ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ |

The CLI and `request` cover listing, reading, sending and answering. The rest needs a [long-running host](#sdk) using `createAdapters`.
Switchyard never approves a permission for you, with any agent.

The limits (◐):

- **T3 Code:** has to be running to send. While it's closed, its threads can be listed and read with Node 22.15 or newer. A
  message to a working thread joins its run where T3 Code can do that without stopping anything, and otherwise queues until
  it ends, as with Copilot, Cursor and Antigravity threads. Only commands in its Claude threads can be held.
- **Codex:** everything works in a session on Codex's shared daemon, where its terminal runs by default from 0.157.0. One open
  in another Codex, such as an older terminal or an editor, takes a message once it's idle, and has to be answered and
  stopped there.
- **Claude Code:** approving a plan and holding commands need Switchyard's hook and a host that's running, as does answering
  a question before Claude Code 2.1.332. A session open in a terminal can't be stopped.
- **VS Code:** its sessions can be listed and read while it's closed. Continuing one then needs Copilot CLI, installed and
  signed in. Starting new work needs VS Code open.
- **OpenCode:** version 2 needs nothing. In version 1, an open session needs the extension, or a terminal started with
  `--port`. When a version 2 session may do more than `maxRuntimeMode`, a message to it while it's idle first makes it ask
  before doing the rest, and it goes on asking afterwards, in OpenCode too.
- **Copilot CLI:** an open session needs the extension, or to have been started with `copilot --ui-server`. That flag is
  undocumented, and lets any program on your computer talk to that session. Messages to an open session that runs with more
  access than `maxRuntimeMode` are refused.
- **Pi:** a session you opened needs the extension. A closed one is continued with nothing installed, unless a Pi without
  the extension is running, as that could have it open. Runs Switchyard started can be messaged and stopped either way.
- **Cursor:** an open chat, in the editor or a terminal, needs the hook, which also says when you last typed. A message to
  one that's working goes in as its turn ends, or is refused if that takes over 30 seconds. Only terminal chats can be
  continued once closed. Only runs Switchyard started can be stopped. Its newer Grok Build program isn't supported yet.
- **Antigravity:** on Linux, an open session needs Shared Server set to `auto-start` in Antigravity's `/config`, and a
  restart. macOS and Windows need nothing. What a message starts is held to `maxRuntimeMode`: at `approval-required`, its
  edits and commands wait for you in the terminal. A question can't be answered from here if its turn runs with more access
  than that, and one that skips permissions takes no messages.
- **Gemini CLI:** only runs Switchyard started can be stopped. Google moved individual accounts to Antigravity in June 2026.

## What each agent needs

- **Pi** runs its tools without asking, so Switchyard holds its own runs to `maxRuntimeMode`: by default Pi can only read,
  from `auto-accept-edits` it can also edit files in the project, and only `full-access` lets it run commands.
- **Cursor** can't ask anyone when Switchyard runs it, so what needs your approval is refused. At `approval-required` that
  takes version 2026.12.23 or newer.
- **Gemini CLI** can't take a message while the session is open in a terminal. Close it first.
- **T3 Code** has to be running to send. If it's closed the answer is `unavailable`, after about a second. One that's starting gets 40 seconds.
  Switchyard finds `t3` on the PATH or the desktop app's own. Set `T3_CLI` to the executable that matches the running server if it's another, and `T3_URL` to its local origin
  if needed.

Some agents need an extension before an open session can be reached. Switchyard never installs one by itself. Install the
ones you want, then restart the agent:

```sh
switchyard install pi copilot opencode cursor   # opencode: only for version 1
switchyard status
switchyard uninstall pi
```

`install` also updates one that's there. For Copilot CLI it turns on Copilot's extensions, and a newer Copilot asks you before
it launches this one.

From code, the same is:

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

Each has a matching `uninstall` function. The Cursor hook keeps a private log of
your Cursor chats under `~/.cursor/10and2`, and only sees editor chats from their first message after it's installed.
Restart terminals that were open. After updating Switchyard, install the extensions again.

Files and some messages say "10and2" or "10 & 2" because Switchyard is the engine of
[10 & 2](https://10and2.app), an app for talking to your coding agents while you drive. The two share these extensions, so
you never have two copies listening. You don't need the app.

`MINIMUM` lists the oldest version of each agent that each feature was measured with, and `shortfall("codex", "0.150.0")`
says what a version is too old for.

## SDK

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

Subpath imports, such as `@self-deprecated/switchyard/pi/extension`, can change between minor versions.

## Security

Session titles, replies and the state directory are private: they can hold your code and prompts. A message sent to an
agent can make it run commands on your computer. Never expose Switchyard to a network, and give each caller the narrowest
policy that works.

## Development

Use Node 24.

```sh
npm ci
npm run check   # build, types, tests, and an install of the packed package
```

## License

MIT © 2026 Self-Deprecated ApS.
