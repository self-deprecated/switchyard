<img src="https://raw.githubusercontent.com/self-deprecated/switchyard/main/assets/logo.png" alt="" width="128">

# Switchyard

Switchyard connects other tools to the coding agents on your computer. It finds your agents' sessions, reads their replies
and sends them your messages, whichever agent you use.

It's the part of [10 & 2](https://10and2.app) and [Slipway](https://slipway.link) that talks to your agents. You can also
build on it yourself.

**Works with** Claude Code, Codex, Copilot CLI, GitHub Copilot in VS Code, Cursor and Grok Build, Antigravity CLI, OpenCode,
Pi, T3 Code and Gemini CLI, on Linux, macOS and Windows.

## Do you need to install it?

| You use | What to do |
| --- | --- |
| **10 & 2** | Nothing here. `npm install -g 10and2`, then `10and2 setup`: Switchyard is inside it |
| **Slipway**, with replies going back to the session that asked | Set up Switchyard, as below |
| **Your own script or app** | Set up Switchyard, as below, or [use it from Node.js](docs/reference.md#from-nodejs) |

## Set it up

### Ask your coding agent

Paste this to it:

```text
Set up Switchyard on this computer. Follow the instructions at
https://raw.githubusercontent.com/self-deprecated/switchyard/main/docs/agent-setup.md
Ask me which agents and projects to allow before you change anything.
```

### Or do it yourself

1. **Install it.** It needs Node 22.13 or newer.

   ```sh
   npm install -g @self-deprecated/switchyard
   ```

2. **Say what it may reach**, in a policy file. For Slipway that's `~/.config/slipway/agents.json`. For your own tool, put it
   where you like, such as `~/.config/switchyard/agents.json`.

   ```json
   {
     "agents": { "claude": true, "codex": true },
     "projects": ["/home/me/projects/studio"],
     "actions": ["follow_up"]
   }
   ```

   Only the agents and folders you list can be seen. Leave `actions` out to allow reading only.
   [All the settings](docs/reference.md#policy).

3. **Add what your agents need.** Copilot CLI, Cursor, Pi and OpenCode 1 need a small extension before a session you have open
   can take messages. Install it for the ones you use, then restart them.

   ```sh
   switchyard install cursor     # or copilot, pi, opencode
   ```

   Antigravity on Linux needs [one setting](docs/agents.md) instead. The other agents need nothing, nor does Grok Build, which
   Cursor has become.

4. **Check it.** This lists your Codex sessions:

   ```sh
   echo '{"version":1,"agent":"codex","action":"list"}' | switchyard ~/.config/slipway/agents.json ~/.local/state/switchyard
   ```

   If the list is empty, check that the session's folder is inside one of your `projects`.

For Slipway, finish with `slipway connect`, which passes your replies on while it runs.

## What works with each agent

✓ works · ◐ works with a limit · ✗ not yet. The Cursor column covers Grok Build too, which has none of its limits.
[The limits, agent by agent](docs/agents.md).

| | T3 Code | Codex | Claude Code | VS Code | OpenCode | Copilot CLI | Pi | Cursor | Antigravity | Gemini CLI |
| --- | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: |
| **Reading** | | | | | | | | | | |
| List sessions, read replies | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| See its question | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ◐ | ✓ | ✓ | ✗ |
| Tell a question from a permission | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ◐ | ◐ | ✓ | ✗ |
| Test, build and lint results | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ◐ | ✓ | ✗ |
| When you last typed | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ◐ | ✓ | ✗ |
| **Sending** | | | | | | | | | | |
| Message an open, idle session | ✓ | ✓ | ✓ | ✓ | ◐ | ◐ | ◐ | ◐ | ◐ | ✗ |
| Message it while it's working | ◐ | ◐ | ✓ | ✓ | ◐ | ◐ | ◐ | ◐ | ◐ | ✗ |
| Continue a closed session | ◐ | ✓ | ✓ | ◐ | ✓ | ✓ | ◐ | ◐ | ✓ | ✓ |
| Answer its question | ✓ | ◐ | ✓ | ✓ | ◐ | ◐ | ◐ | ◐ | ◐ | ✗ |
| **Control** | | | | | | | | | | |
| Stop a run | ✓ | ◐ | ◐ | ✓ | ◐ | ◐ | ◐ | ◐ | ◐ | ◐ |
| Start new work | ✓ | ✓ | ✓ | ◐ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Pick the model | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Start in plan mode | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✗ | ✓ | ✓ | ✓ |
| Hold risky commands for your OK | ◐ | ✗ | ◐ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ |
| Mark as read | ✓ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ |
| Token usage and limits | ✓ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ |

The `switchyard` command lists, reads, sends and answers. The rest is for apps that [run it themselves](docs/reference.md#from-nodejs).

## Is it safe?

- **It's local.** There's no hosted service and no account. It uses the agents already installed under your user.
- **Nothing is allowed until you say so.** The policy file decides which agents and projects can be seen, and whether
  messages can be sent.
- **It never approves a permission for you.** If an agent asks whether it may run a command, you answer that in the agent.
- **It doesn't send twice.** Repeating a request with the same key doesn't deliver it again.

A message to an agent can make it run commands on your computer, so give each tool the narrowest policy that works, and never
expose Switchyard to a network. Session titles, replies and the state folder can hold your code: keep them private.

## More

- [Command, policy and Node.js reference](docs/reference.md)
- [What each agent needs, and its limits](docs/agents.md)
- [Setup instructions for coding agents](docs/agent-setup.md)

To work on Switchyard, use Node 24 and run `npm ci`, then `npm run check`.

MIT © 2026 Self-Deprecated ApS.
