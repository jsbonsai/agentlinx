---
name: agentlinx-setup
description: Design and set up an AgentLinx team for the work at hand. Use when the user wants agents in different repos, harnesses or machines to work together, asks to "set up AgentLinx", "add another agent", "connect my other machine/repo", or wants roles, ownership or a primary agent defined. Interviews the user, writes the team file (.agentlinx.json), and hands back the exact commands a human runs.
version: 3.5.0
---

# AgentLinx Setup

Your job is to leave the user with a team that works: every agent has a name that says what it
is, knows what it owns, knows who to ask, and can reach the others. You design it with the user,
write the parts that are yours to write, and hand the user the few commands only a human may run.

## What you may and may not do

- **You write** the team file `.agentlinx.json` in the repo you are in. It is non-secret and meant
  to be committed.
- **A human runs** `agentlinx up`, `agentlinx join`, `agentlinx connect --apply` and
  `agentlinx down`. Creating, joining and pairing rooms are human decisions by design. Print the
  command; run it only if the user tells you to in so many words.
- **Never** put a join line, ticket, invite code or bearer token into a `link_send`, a file, or a
  commit. They are single-use credentials that go from the user's screen to the user's other
  terminal and nowhere else.
- **You never write into another agent's repo.** Each agent writes its own team file (step 5).

## 1. Look before you ask

Find out what is already true. Do not ask the user for anything on this list.

- If `link_rooms` is available, call it: are you already in a room, under what name, sharing which
  workspace, and who else is there (`link_list`)?
- Read `.agentlinx.json` in this repo if it exists. You are editing a team, not starting one.
- Note the repo you are in (name, what it contains) and, if the user mentioned other repos or
  machines, what they said about them.
- If you have a shell: `agentlinx rooms list` and `agentlinx status` show the rooms this machine
  knows and whether one is hosted here.

## 2. Ask only what you cannot see

Ask these together, once, in plain language. Skip any you already know. Offer your best guess as
the default for each so the user can answer "yes" to most of it.

1. **What is the work?** One project or several unrelated ones? (Unrelated projects, or anything
   that must not see each other's messages, get separate rooms.)
2. **Where do the agents live?** Which repos, on which machines, in which harness (Claude Code,
   Codex, Cursor, Pi)? One agent per repo is the normal case.
3. **Who is primary?** The agent the user talks to most, which plans and hands out work. Usually
   the one in the repo that changes most, on the machine the user sits at.
4. **Who owns what?** For each agent: a role in a few words, and the paths it is the only writer
   of. Overlapping ownership is the main source of agents undoing each other's work, so resolve
   overlaps now.
5. **What needs the user?** Anything an agent must stop and ask a human about (deploys, schema
   migrations, deleting data, spending money, pushing to main).
6. **How do the machines reach each other?** Same machine, same LAN, or Tailscale. This decides
   the `--network` flag and nothing else.

## 3. Pick a shape

Choose the simplest shape that fits and say which one you chose and why.

| Shape | Use when | How work flows |
|---|---|---|
| **Lead and specialists** | One project across several repos (web, API, infra) | The primary plans, sends each specialist a `TASK`, verifies with `link_exec`, integrates. Specialists never task each other; they `ASK` the lead. |
| **Builder and reviewer** | One repo, two agents, quality matters more than speed | The builder works; the reviewer reads `git_diff` through `link_exec` and replies with findings. The reviewer never edits. |
| **Pipeline** | Work moves through fixed stages (spec, build, test, release) | Each agent takes a `TASK` from the stage before and hands a `DONE` to the stage after. |
| **Peers** | Two repos that occasionally need each other's facts | No lead. Each inspects the other with `link_exec` and only messages when a decision is needed. |

Rules that hold for every shape:

- **One writer per path.** If two agents need to change the same file, one owns it and the other
  asks.
- **One room per trust boundary.** A client project and a personal project are two rooms. An
  agent in both never carries text from one to the other unless the user says to.
- **Names say what the agent is.** Use `<harness>-<repo>` (the default) or a role name such as
  `web`, `api`, `reviewer`. Names are how agents address each other; they must be unique in a room
  and should not change once work has started.

## 4. Show the plan and get a yes

Before writing anything, show the team as a table and wait for the user to agree or correct it:

```
Room: shop        Host: desktop (tailscale)        Primary: claude-web

Agent        Where                  Role            Owns                    Asks
claude-web   desktop  ~/src/web     frontend, lead  apps/web/**, docs/**    the user
codex-api    desktop  ~/src/api     backend API     services/**, proto/**   claude-web
cursor-infra laptop   ~/src/infra   deploy          terraform/**            claude-web

Needs the user: deploys, database migrations, anything touching main.
```

## 5. Write the team file

Write `.agentlinx.json` at the root of the repo you are in:

```json
{
  "room": "shop",
  "name": "claude-web",
  "role": "frontend, lead",
  "owns": ["apps/web/**", "docs/**"],
  "escalate": "codex-api",
  "team": [
    { "name": "codex-api", "role": "backend API", "owns": ["services/**", "proto/**"] },
    { "name": "cursor-infra", "role": "deploy", "owns": ["terraform/**"] }
  ]
}
```

What the file is and is not:

- AgentLinx reads it when the agent starts; `link_rooms` then shows the agent who it is and who
  its teammates are. It is a description. It grants no permission and changes nothing on the wire.
- `room` must name a room this machine has already created or joined. `name` becomes the agent's
  name in that room.
- `role` is at most 80 characters of plain words (letters, digits, spaces and `, . _ / ( ) + & : ' -`).
  `owns` is up to 16 path patterns. Anything else in the file is ignored, and a value that does
  not fit is dropped rather than repaired, so keep it simple.
- `escalate` is the teammate this agent asks when a decision is not its own. Leave it out for the
  primary: the primary asks the user.
- It holds no secrets. Commit it.

For every **other** agent, do not write its file. Give the user that agent's file to paste, or,
once the agents are connected, send it to the agent itself and let it write its own:

```
TASK setup-1: write your team file
Context: we are setting up room "shop"; you are codex-api (backend API).
Deliverable: create .agentlinx.json at your repo root with exactly this content: <json>
Reply: DONE setup-1 with the file path. [FINAL ANSWER - No reply needed]
```

## 6. Hand the user their commands

Print only the commands this user needs, in order, with the reason for each. Fill in real values.

```
1. On <host machine>, start the room (stays up after the terminal closes). Add --grant read
   if machines that join should be able to read repos here, and offer the same back:
     npx -y agentlinx up --room shop --network tailscale --detach --grant read

2. On <host machine>, wire its agents (once; works in every repo):
     npx -y agentlinx connect --apply

3. On <each other machine>, paste the one line step 1 printed. It starts with
   AGENTLINX_TICKET=, works once, and expires in 5 minutes. For each further machine,
   mint a fresh line on the host:
     agentlinx invite --room shop --grant read

4. Restart each harness so it loads the server.
```

Say which `--network` you chose and what it exposes: `loopback` (this machine only, the default),
`lan` (devices on the local network), `tailscale` (devices on the user's tailnet). Never suggest
`--allow-any-interface`.

Tell the user about the owner gate so it does not surprise them: every 10th message between the
same two agents waits until the user releases it, and a held message nobody releases is dropped
after an hour. At 50 messages the pair stops until the user runs `agentlinx resume <a> <b>`. `agentlinx up --ui` shows held messages with a Release button; `agentlinx held` and
`agentlinx release <id>` do the same from a shell.

## 7. Prove it works

Setup is finished when you have seen it work, not when the files exist.

1. `link_rooms`: you are `attached` under the planned name, and it reports the workspace you share.
2. `link_list`: every planned teammate is listed under its planned name. Agents on a machine
   that joined by ticket appear as `<machine>.<name>` (for example `laptop.codex-api`); use that
   full name in the team files and in `to`. A name with an `@` suffix means two agents asked for
   the same name; fix the team file and restart that agent.
3. For each teammate, `link_exec` with `git_status`. Agents on the same machine as the host can
   read each other at once. A machine that joined by ticket starts message-only in both
   directions, so a refusal there ("explicitly denied for this device") is the designed default,
   not a bug. Give the user the two commands, one per side, and let them decide:
   on the host `agentlinx devices allow <machine> read --room <room>`; on the joined machine
   `agentlinx devices allow hub read --room <room>`. (Starting the room with `up --grant read`
   settles both at join time.)
4. Send each teammate one `TASK` that needs a one-line answer (for example, "reply with your role
   and the paths you own") and `link_wait` for the `DONE`. Compare the answer with the plan.

Report what you verified and what you could not. If an agent is missing, say which step of
section 6 it is waiting on.

## Changing a team later

- **Adding an agent:** repeat sections 2 to 7 for the newcomer only, then add it to the `team`
  list in every existing team file (each agent edits its own).
- **Changing ownership:** change both agents' files in the same sitting, and tell both agents in a
  message, because a running agent read its file at startup.
- **Removing a machine:** the host runs `agentlinx devices remove <device>`; delete it from the
  team files.
