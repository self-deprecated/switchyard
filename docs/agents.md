# What each agent needs, and its limits

[Back to the README](../README.md)

Switchyard never approves a permission for you, with any agent.

## Setup

| Agent | For a session you have open | Otherwise |
| --- | --- | --- |
| Claude Code, Codex, VS Code | Nothing | VS Code: Copilot CLI, to continue a session while it's closed |
| T3 Code | T3 Code running | `t3` on the PATH, or the desktop app. `T3_CLI` names another one, and `T3_URL` its local address |
| Antigravity | **Linux:** set Shared Server to `auto-start` in its `/config`, then restart it. macOS and Windows: nothing | Nothing |
| Copilot CLI | `switchyard install copilot`, then restart it and say yes if it asks to launch the extension | Nothing |
| Grok Build | Nothing | Nothing |
| Cursor, before Grok Build | `switchyard install cursor`, then restart open terminals | Version 2026.12.23 or newer at `approval-required` |
| Pi | `switchyard install pi`, then restart it | Nothing |
| OpenCode | **Version 2:** nothing. **Version 1:** `switchyard install opencode`, then restart it | Nothing |
| Gemini CLI | Can't be reached: close the session first | Nothing |

After updating Switchyard, run `switchyard install` again for the ones you use.

The Cursor extension keeps a private log of your Cursor chats under `~/.cursor/10and2`, and only sees editor chats from their
first message after it's installed. Files and some messages say "10and2" or "10 & 2" because the two share these extensions,
so you never have two copies listening.

## Limits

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
- **Cursor and Grok Build:** Cursor became Grok Build in November 2026, and both are `cursor` here.
  - **Grok Build:** everything the chart has a ✓ or ◐ for works in full, with nothing to install. What a message starts can
    only do what `maxRuntimeMode` allows: by default, read and ask. On Windows, a message to a session that's in one long
    step is refused after 30 seconds, with nothing sent.
  - **Cursor's own terminal program:** an open chat needs the extension to take messages. One sent while it's working goes in
    as its turn ends, or is refused if that takes over 30 seconds. Its questions can be seen, but have to be answered there.
    Only runs Switchyard started can be stopped.
  - **The editor:** the extension is needed for its chats, which can't be continued once closed. Where Cursor has turned on
    its background service for your account, its questions can be answered and its runs stopped too.
- **Antigravity:** on Linux, an open session needs Shared Server set to `auto-start` in Antigravity's `/config`, and a
  restart. macOS and Windows need nothing. What a message starts is held to `maxRuntimeMode`: at `approval-required`, its
  edits and commands wait for you in the terminal. A question can't be answered from here if its turn runs with more access
  than that, and one that skips permissions takes no messages.
- **Gemini CLI:** only runs Switchyard started can be stopped. Google moved individual accounts to Antigravity in June 2026.

When Switchyard runs an agent itself, what the agent may do is held to the policy's `maxRuntimeMode`:

- **Pi** can only read by default. From `auto-accept-edits` it can also edit files in the project, and only `full-access`
  lets it run commands.
- **Cursor and Grok Build** can't ask anyone, so what needs your approval is refused.

`MINIMUM` in the package lists the oldest version of each agent that each feature was measured with.
