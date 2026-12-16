# SkySuite bar for Claude Code

The SkySuite bar puts SkySuite above the prompt in Claude Code: Deals, To-dos and Knowledge buttons that open SkySuite's screens in the chat, and an Activity button that shows what the session did with SkySuite. It also offers optional checks of your company's rules before emails, meetings and setup changes, off by default.

It is an add-on to the official SkySuite plugin (or the SkySuite connector), which provides the SkySuite tools. Install that first, from Claude's plugin directory.

## Install

```
claude plugin marketplace add skysuite-ai/skysuite-tools
claude plugin install skysuite-bar@skysuite-tools
```

Or, inside Claude Code: `/plugin marketplace add skysuite-ai/skysuite-tools`, then `/plugin install skysuite-bar@skysuite-tools`. Restart Claude Code once.

The bar shows in Claude Code: the terminal, the Code tab of the Claude desktop app, and the VS Code extension. Claude's web and mobile chat do not run it.

**For a whole company:** an admin can add the `skysuite-tools` marketplace and enable `skysuite-bar` in the organization's managed settings. On Team and Enterprise plans, Claude Code does not run the route note hooks of add-ons people install themselves; the bar still works.

## What this add-on sends and runs

- It runs one hooks module, `hooks/register.tsx`, inside Claude Code (no scripts, no other programs).
- It makes no network calls of its own. It only calls the SkySuite connector you already signed in to (its `list_skills` tool, and `list_agents` when the route note is on), and keeps what it tracks for the current session only.
- It reads no key or password.

## What it does

- **Reads your company's skill list at the start of a session.** It calls the connector's `list_skills` tool (and `list_agents`, for the route note below). Nothing from them is added to the prompt, except the route note below when you turn it on (agent names, roles and skill names, each trimmed to one short line). The agent list is read for the Agents button. If SkySuite cannot be reached, one pop-up says so, the bar shows why, and later prompts retry in the background with a growing pause (a prompt never waits).
- **It never blocks anything.** It does not check or stop other connectors' tools. If your company wants Claude to read a rules skill before an email, a meeting or a setup change, put that in a SkySuite company rule (SkySuite sends company rules to Claude when the connector connects).
- **Route note (a suggestion only; off unless you set `SKYSUITE_ROUTER=on`).** Your company's SkySuite agents are read live from SkySuite (each agent's name, role and the skills it owns). When a prompt you type clearly reads like one agent's work, a short note is added to Claude's context suggesting Claude read that agent's playbook and the skill that fits. The same note is shown to you word for word as a pop-up and kept in full in the Activity list, so nothing reaches Claude that you cannot see. Only prompts you type get a note. It reads: "[SkySuite route note, a suggestion only] This message looks like work for the company's <agent> agent. If it is, open <its playbook> before answering, and work the way it says. If it clearly is not, ignore this note. The person may always choose differently." A prompt that fits two agents, or none, gets no note; each agent is suggested at most once per session; slash commands get none. No agent or company names are built into the plugin.
- **The SkySuite bar above the prompt.** On the left, buttons that open SkySuite's screen in the chat on that tab: Deals, To-dos and Knowledge (pressing one sends a short request asking Claude to open that screen). On the right: Agents, Activity, and two small rings, context (C) and your weekly limit (W). The rings are grey, amber from 60% and red from 80%, and show the exact figure and reset time on hover (the weekly ring appears on a Claude subscription). Activity opens a sheet: connection and usage on top (context, tokens read this session, 5-hour and weekly limits), then two lists and the plugin version. **Loaded into this chat**: what Claude had at the start (from the app's own context breakdown) and then, grouped by the agent picked at the time, everything loaded since, each item marked ☁ SkySuite or ✳ Claude (Claude's own files, web pages, skills and other connectors), with a SkySuite versus Claude token split on top. Connector instructions (where SkySuite's rules and notes arrive) are shown as shared, since the app does not split them by connector. **What Claude did**: changes and steps, the latest three of each. Every group is one line until you open it. The lists are display only: nothing in them is added to Claude's context.
- **Agents.** The Agents button lists your company's SkySuite agents. Pick one and the bar takes its colour and name; every prompt then asks Claude to work as that agent (its playbook first) until you pick another, or Auto, where Claude decides.
- **A small tag** under each SkySuite tool call in the chat, and a pop-up when something is saved or changed in SkySuite.
- **`/skysuite-status`** prints the same summary as text.

### Switch

One environment variable, off by default.

- `SKYSUITE_ROUTER=on` turns the route note on.
- To turn the whole hooks module off, disable or uninstall the plugin in `/plugin`.


To turn the whole add-on off, disable or uninstall `skysuite-bar` in `/plugin`.

## Tests

`claude plugin test plugins/skysuite-bar` runs the tests in `tests/`.

## Support

https://skysuite.ai
