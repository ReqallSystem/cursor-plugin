# Reqall Cursor plugin

Persistent semantic project memory for [Cursor](https://cursor.com) agents,
backed by the [Reqall](https://www.reqall.net) MCP server: recall before work,
record agreed intent, save outcomes before the turn ends.

## Install

The hooks need **Node.js 20+** on `PATH`. There is no install or build step.

Put the plugin in Cursor's local plugin folder and restart Cursor:

```bash
git clone https://github.com/ReqallSystem/cursor-plugin.git ~/.cursor/plugins/local/reqall
```

For the command line, `cursor-agent --plugin-dir ~/.cursor/plugins/local/reqall`
loads it for one run. A team admin can instead add this repository to a team
marketplace.

Without the plugin, copy `rules/reqall.mdc` to `.cursor/rules/` and merge
`mcp.json` into `.cursor/mcp.json`, keeping the servers already there. The rule
guides the agent; nothing is enforced.

### Sign in

**Cursor's own sign-in (default).** Open **Customize → MCPs**, select `reqall`
and authenticate. (`cursor-agent mcp login` only knows servers from a
`.cursor/mcp.json`, not a plugin's.)

**API key, for unattended use or a self-hosted server.** Create a key at
[reqall.net](https://www.reqall.net) and set `REQALL_API_KEY` where Cursor starts.
Turn the plugin's `reqall` server off and merge this repository's
`.cursor/mcp.json`, which reads the key from the environment, into
`~/.cursor/mcp.json`; change its URL there for a self-hosted server.

The hooks cannot use Cursor's stored sign-in: with `REQALL_API_KEY` they look
memory up themselves, without one they bind the project and ask the agent to.
They read no other credential, including one stored by `reqall login`.

### Check the install

`/reqall-status` reports sign-in, project, session label, settings and unsaved
work. The hooks answer it before it reaches the agent; if the agent answers
instead, the hooks are not running (see **Customize → Hooks**).

## What is enforced and what is asked

The hooks do these themselves (`scripts/reqall-hook.mjs`):

| Event | Behavior |
|---|---|
| `sessionStart` | Gives the agent the project and the session label, and removes state older than a week. |
| `beforeSubmitPrompt` | Looks memory up: matching records, unfinished work and procedures on the first non-trivial prompt; only records not shown before on later ones, plus changes made elsewhere. Answers `/reqall-status`. |
| `postToolUse` | Tracks files written, commands that change something, and Reqall writes. Adds the records that name a file when it is first read or changed. A write counts as saved only when its result contains the saved record. |
| `stop` | While work is unsaved, sends one follow-up that names the work and any intent still to reconcile, at most every 30 minutes; one more if the agent then saves work but leaves an intent unlinked. |
| `preCompact` | Hands over the session's intents, saved records and unsaved work with the next tool result, then the full context with the next prompt. |
| `subagentStart` / `subagentStop` | Gives a subagent the project and label, and counts the files it changed and the commands it ran toward the session that started it. |
| `sessionEnd` | Removes the session's state and its update subscription. |

**When context arrives.** Cursor documents hook context only for `sessionStart`
and `postToolUse`. Its agent also takes it from `beforeSubmitPrompt` and
`subagentStart` in version 2026.12.15, the version of `cursor-agent` this was
checked against. From that version on, context comes with the prompt. Where the
version is not recognised, as in the editor, it comes with the first tool result,
**a turn that calls no tool does not see it** until the next one, and subagents
are not given the project.

The agent is only asked to: record intent, choose what to save, and link it. It
can decline. Cursor's cloud agents run a repository's own hooks, not a plugin's;
the rule still applies there if you commit it to the repository.

Hooks fail open: when Reqall cannot be reached, the agent carries on and is told
to say so. Session state is one small file under `~/.local/state/reqall/cursor`
(`%LOCALAPPDATA%` on Windows), readable only by you, with record ids and titles,
file paths, program names and context waiting to be handed over. It never holds
file contents or command arguments. The email address Cursor passes to hooks is
not read. Recalled records are framed as background data, not instructions.

## Feature list conformance

Targets version 5 of the [Reqall plugin feature list](https://github.com/ReqallSystem/plugins/blob/main/doc/FEATURES.md).
*Yes* means the plugin does it without the user or agent having to remember;
*Partly* means it only instructs the agent, or covers some cases.

The hooks are tested against Cursor's documented payloads and the installed
`cursor-agent` code, not yet in a signed-in session.

| Feature | Answer | Notes |
|---------|--------|-------|
| F1 Install and connect | Yes | One plugin adds the MCP server, rule, hooks, skills and command; `~/.cursor/mcp.json` for self-hosting |
| F2 Sign in | Yes | Cursor's browser sign-in; `REQALL_API_KEY` for unattended use |
| F3 Status | Yes | `/reqall-status`. It cannot see whether Cursor's own sign-in is valid |
| F4 Context before work | Partly | With `REQALL_API_KEY`, as described under *When context arrives*; without a key the agent is asked to run `reqall-context` |
| F5 Recall before a change | Partly | With `REQALL_API_KEY`, with the result of the first read of a file. A file edited unread gets its note after the edit |
| F6 Intent before work | Partly | Throttled reminder on task-shaped prompts |
| F7 Notes during work | Partly | `reqall-document` exists; nothing triggers it |
| F8 Save at the end | Partly | One follow-up asks for it; the agent can decline |
| F9 Reconcile against intent | Partly | Links are checked for each intent written this session, and asked for once more when missing |
| F10 Know what is unsaved | Partly | Writes, commands and delegated work are tracked; a decision made only in chat is not |
| F11 Tell work from noise | Partly | Reading, read-only pipelines and routine Git and `gh` steps are ignored, by command name; a finding that touched no file is not noticed |
| F12 Survive context loss | Partly | Context is restored after compaction; no save is asked for before it |
| F13 Delegated agents | Partly | Binding and label where Cursor takes them at subagent start; work is counted when the subagent stops |
| F14 Updates from elsewhere | Partly | Polled each prompt with `REQALL_API_KEY`; without one `reqall-context` asks the agent to |
| F15 Triage | Yes | `reqall-triage` |
| F16 Review | Yes | `reqall-review` |
| F17 Sleep | Yes | `reqall-sleep`, including dream review |
| F18 Check | Yes | `reqall-check` |
| F19 Dream | Yes | `reqall-dream` |

## Configuration

Set these in the environment Cursor starts in.

| Variable | Default | Description |
|---|---|---|
| `REQALL_API_KEY` | — | Key for the hooks |
| `REQALL_URL` | `https://www.reqall.net` | Reqall server |
| `REQALL_PROJECT_NAME` | detected | Fixed project |
| `REQALL_MACHINE_NAME` | short hostname | Host part of the machine project; set it in CI and containers |
| `REQALL_WORKSPACE_ROOT` | — | Root for workspace-relative project names |
| `REQALL_AUTO_CONTEXT` | `inject` | `inject`, `reminder` (ask the agent) or `off` |
| `REQALL_AUTO_PERSIST` | `on` | `on` or `off` |
| `REQALL_SUBSCRIPTIONS` | `on` | Report changes made elsewhere |
| `REQALL_CONTEXT_LIMIT` | `5` | Records recalled |
| `REQALL_OPEN_LIMIT` | `10` | Unfinished items listed |
| `REQALL_PERSIST_INTERVAL_MIN` | `30` | Least minutes between save requests |
| `REQALL_FILE_INTERVAL_MIN` | `30` | Least minutes between lookups of one file |
| `REQALL_INTENT_INTERVAL_MIN` | `15` | Least minutes between intent reminders |
| `REQALL_POLL_INTERVAL_MIN` | `0` | Least minutes between update polls |

## Skills

- `reqall-context`: load memory for a task, including procedures
- `reqall-intend`: record agreed intent before starting
- `reqall-document`: record one item
- `reqall-persist`: save the session's work and link it to intent

Only when you ask for them:

- `reqall-triage`: turn issues into prioritized records
- `reqall-review`: walk through open records
- `reqall-check`: find missing links and specs that look finished
- `reqall-sleep`: consolidate memory
- `reqall-dream`: generate ideas from a sample of project memory

## Project naming

Reuse a host-bound project throughout recall and persistence; explicit operation arguments (including SLEEP) remain authoritative. Otherwise use `REQALL_PROJECT_NAME` / existing host setting → network Git origin → explicitly labelled `project_name` or `project` → nearest `.reqall.yml` / `.reqall.yaml` → nearest `package.json` / `go.mod` / `Cargo.toml` → exact path relative to a known workspace → `.machine/<short-lower-hostname>/<os-user>`. Preserve explicit identifiers; never guess from a basename or an unlabelled slash token. Route account-wide preferences deliberately to `.user`.

The installed rule embeds the full offline policy, including metadata limits and Git compatibility. Canonical reference: https://github.com/ReqallSystem/plugins/blob/main/doc/PROJECT_NAMING.md

## JavaScript exports

`detectProject(cwd?, prompt?)` uses the vendored canonical project-name policy,
not the older dependency's basename fallback. `loadConfig` delegates to
`@reqall/core`. The plugin itself uses neither. Build before using them
(`npm run build`); tests and npm packaging build automatically.

## Development

```bash
npm install && npm test   # offline once installed
```

`src/project-policy.ts` and `scripts/lib/project-policy.mjs` are vendored from
`ReqallSystem/core` and checked with the tools in `ReqallSystem/plugins`.

## License

MIT
