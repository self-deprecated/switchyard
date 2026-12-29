# Set up Switchyard: instructions for a coding agent

You're setting up [Switchyard](https://github.com/self-deprecated/switchyard) on the user's computer. It lets another tool,
usually Slipway, read the user's coding agent sessions and send messages to them. What you allow here decides what that tool
can see and do, so **the user chooses, and you never widen it yourself**.

## Rules

- Ask before you install or change anything, and say what will change.
- Allow only the agents and folders the user names. Don't use `"*"` for the projects unless they ask for all of them.
- Never replace a policy file that's there. Show the user what's in it, and change only what they agree to.
- Never send a message to one of the user's sessions as a test, unless they pick the session and the words.
- Session titles and replies are private. Say how many sessions you found, not what's in them.
- Don't use `sudo`. Don't sign in to anything for the user.

## 1. Find out what's here

```sh
node --version
npm ls -g --depth=0
```

Node has to be 22.13 or newer. If it isn't, stop and ask how the user would like to update it.

See which of these commands exist: `claude`, `codex`, `copilot`, `code`, `cursor-agent`, `grok`, `agy`, `opencode`, `pi`,
`t3`, `gemini`. Then see which of the tools that use Switchyard are here: `10and2`, `slipway`.

If there's a `switchyard` command already, `switchyard --version` says which. One that only prints how to use the command is an
old one. Find where it came from before you replace it: another tool may have installed it for itself.

## 2. Ask the user

1. **What is this for?**
   - **10 & 2:** Switchyard is already inside it, so there's nothing to install here. The user runs
     `npm install -g 10and2` and `10and2 setup` themselves. Stop here if that's all they want.
   - **Slipway:** the policy file is `~/.config/slipway/agents.json`, or what `SLIPWAY_AGENT_POLICY` says.
   - **Something else:** ask where its policy file should be. `~/.config/switchyard/agents.json` is a good default.
2. **Which agents may it reach?** Offer the ones you found.
3. **Which project folders?** You need absolute paths. Suggest the project you're in.
4. **May it send messages, or only read?** Slipway needs to send, to pass the user's replies on.
5. **May it answer the agents' questions too?** Say that with some agents this includes letting a plan go ahead. Slipway
   doesn't need it. The default is no.

Leave `maxRuntimeMode` out, which keeps it at the safest level, unless the user asks to raise it.

## 3. Install it

```sh
npm install -g @self-deprecated/switchyard
switchyard --version
```

If npm says `EACCES`, npm's global folder belongs to root. Don't use `sudo`: ask the user about a Node of their own, for
example from nvm.

## 4. Write the policy

The names for `agents` are `claude`, `codex`, `copilot`, `vscode`, `cursor`, `antigravity`, `opencode`, `pi`, `t3` and
`gemini`. Grok Build is `cursor`, which it used to be. This allows reading and sending for two agents in one project:

```json
{
  "agents": { "claude": true, "codex": true },
  "projects": ["/absolute/path/to/project"],
  "actions": ["follow_up"]
}
```

- Only reading: leave `actions` out.
- Answering questions too: add `"answer": true`.
- On Windows, write paths as `"C:\\Users\\me\\project"`.

Every other setting is in the [reference](https://github.com/self-deprecated/switchyard/blob/main/docs/reference.md#policy).

## 5. Add what the chosen agents need

Only for agents in the policy, and only if it may send:

| Agent | What to do |
| --- | --- |
| `copilot` | `switchyard install copilot`. The user restarts Copilot, and says yes if it asks to launch the extension |
| `cursor` | Nothing for Grok Build (`grok --version` says 2 or newer). For Cursor's editor or `cursor-agent`: `switchyard install cursor`. The user restarts Cursor in open terminals |
| `pi` | `switchyard install pi`. The user restarts Pi |
| `opencode` | Version 1 only (`opencode --version`): `switchyard install opencode`. The user restarts OpenCode |
| `antigravity` | On Linux only: the user sets Shared Server to `auto-start` in Antigravity's `/config`, and restarts it |
| the others | Nothing |

These change the agents' own settings, so ask first. `switchyard status` says which are installed. If it only prints how to
use the command, this Switchyard is too old for this step: update it.

## 6. Check it

For each agent in the policy, with the policy file's absolute path:

```sh
echo '{"version":1,"agent":"codex","action":"list"}' | switchyard "$HOME/.config/slipway/agents.json" "$HOME/.local/state/switchyard"
```

In PowerShell:

```powershell
'{"version":1,"agent":"codex","action":"list"}' | switchyard "$HOME\.config\slipway\agents.json" "$HOME\.local\state\switchyard"
```

| You get | It means |
| --- | --- |
| `"ok":true` with sessions | It works |
| `"ok":true` with no sessions | None of that agent's recent sessions is in an allowed folder. Check the paths with the user |
| `"code":"disabled"` | The policy doesn't turn that agent on |
| `"code":"unavailable"` | The agent can't be reached. T3 Code, for one, may have to be running |
| `"code":"managed"` | An organization manages this computer through 10 & 2, so Switchyard can't be used by itself. Stop |
| A message and no JSON | It says what's wrong with the policy or the request |

## 7. Finish

**For Slipway:** the user signs in with `slipway login`, if they haven't. `slipway sessions codex --json` should list the same
sessions. `slipway connect` passes replies on while it runs: ask whether they want to keep it open in a terminal, or have it
start by itself.

**Then tell the user:**

- which agents and folders are allowed, and whether it may send and answer;
- where the policy file is, and that editing it changes this at once;
- which extensions you installed, and what they still have to restart;
- how to undo it: `switchyard uninstall <agent>` for each extension, delete the policy file, then
  `npm uninstall -g @self-deprecated/switchyard`.
