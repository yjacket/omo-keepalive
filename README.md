# omo-keepalive

English | [한국어](README.ko.md)

A Senpi/OMO extension that parks a goal-running OMO session when it hits a
subscription usage limit, then resumes it at the reset time.

## Install

```sh
omo install git:github.com/yjacket/omo-keepalive
```

omo clones the repository into `~/.omo/agent/git/github.com/yjacket/omo-keepalive` and adds it to `packages` in `~/.omo/agent/settings.json`. Type `/reload` in running sessions.

**Update:** `omo update --extensions` updates every git-installed extension; `omo update --extension git:github.com/yjacket/omo-keepalive` updates only this one. Running sessions pick up the change after `/reload` or in a new session.

If you installed with the old copy scripts, delete `~/.omo/agent/extensions/omo-limitless/`, or it loads next to the package.

Previously named omo-limitless. On first load the old data directory is renamed to `~/.omo/keepalive` if the new one does not exist.

## What it does

- While keepalive is on and not parked, the status line shows `🔄`. It disappears after `/keepalive off`.
- While a goal runs, it parks at the next turn boundary once the 5h window reaches 90% or the 7d window reaches 95%. The status line then shows `⏸ 한도 대기 · HH:MM 재개` today, or `⏸ 한도 대기 · M/D HH:MM 재개` when the reset is on another day.
- If the reset is within the lane's `waitLimitMs`, it waits in the session. Otherwise it writes a park record, exits, and gets relaunched at reset.
- After the reset time (plus `resumeGraceMs`) it resumes the goal.
- If the provider returns a limit error before a poll catches it, it parks reactively. When that error carries no reset time, the status line shows `⏸ 한도 대기 · 재개 시각 미정` ("resume time unknown") and keepalive checks usage 30 minutes later. If the limit has cleared, or usage can't be read, it releases the park. If usage still shows the limit, the park becomes a normal usage park, which resumes at the reset time or, when the reset is still unknown, re-checks every `pollMinIntervalMs` (at least 60 s). A failed check retries every 30 minutes, and after 6 hours without a successful check keepalive releases the park.
- A limit on one model family (`You've reached your Fable limit`, or a future `modelBlocks` entry in auth.json for the failing model) does not park: other models still work and OMO's fallback moves on. `All ... accounts ... are currently blocked` parks only when the account itself has a future `blockedUntil`.
- When goal auto-continuation stops at its cap (8 in a row) and OMO marks the goal blocked after a last turn that ended in a limit error, keepalive sets the goal back to active and sends one user message so it goes on with a model that still works. OMO clears its fallback tried list only on a user message, and a message sent by an extension does not unblock a goal. One message per stop; after 3 in a row with no successful turn keepalive stops and notifies. Not while parked, and not while the goal is still active: from OMO 5.1.70 a limit wait does not count toward the cap and OMO keeps retrying on its own.
- If a goal keepalive restarted (at the reset, or by the message above) then stops on a policy refusal (`Claude refused this request`, or OpenAI's `flagged for possible cybersecurity risk`), OMO sends no further continuation and the goal waits for you. keepalive shows `⛔ 거부로 멈춤` in the status line, puts the stop time in its notice, and notifies once. It does not resend or switch models; omo-health handles resuming. The next message you type clears it.
- While keepalive holds your goal paused, automatic runs (goal continuation, todo reminder, notifications, messages from other sessions) run no tools; a message you type - and prompts that `/loop` or hooks send on your behalf - keeps every tool except spawning subagents (`task`, `task_create`). Work already running in the background when the park starts is not stopped.

## Config

`~/.omo/keepalive/config.json`. Missing keys use the default. Invalid values fall back to the default, and one warning notification at session start lists the bad keys (up to 3, then `외 N개`, "N more").
Values can be changed with `/keepalive set`; file edits reach every running session except changes to `enabled`.

| Key | Default | Meaning |
|---|---|---|
| `thresholds.fiveHour` | `90` | 5h window usage (%) that triggers a park |
| `thresholds.sevenDay` | `95` | 7d window usage (%) that triggers a park |
| `waitLimitMs.anthropic-subscription` | `14400000` | Wait in session if reset is within this (ms), else exit and relaunch |
| `waitLimitMs.chatgpt-subscription` | `7200000` | Same, for the ChatGPT subscription |
| `enabled` | `true` | Global switch |
| `pollMinIntervalMs` | `60000` | Minimum usage poll interval (ms) |
| `resumeGraceMs` | `60000` | Grace after reset before resuming (ms) |

## Session park state

`~/.omo/keepalive/park-state/<encodeURIComponent(sessionId)>.json` is atomically replaced only when the public state changes. `resetAt` is Unix milliseconds or null. `allowBackground` permits optional background requests only in an eligible parked session with quota headroom. The health record below is unchanged.

Migration: an existing `warm.<provider>.on: false` in keepalive config still publishes `allowBackground: false` during a park on that subscription (`anthropic-subscription` or `chatgpt-subscription`). It does not change idle warming outside a park or goal resumption.

```json
{"v":1,"sessionId":"example","parked":false,"resetAt":null,"allowBackground":false}
```

## omo-health

The exit-and-relaunch path writes a park record under `~/.omo-health/parks`.
omo-health reads it at reset and relaunches the session in Orca or herdr.

It never exits while background work is running. These hold the exit:

- running subagents and DAG nodes
- background eval cells
- background shell sessions
- monitors
- a pending ask-user question
- a loop-guard hard stop
- any other source whose count it can't read

It waits in place and exits only after all of them are done and the session has handled the
finish notice (the next agent_settled). A reload never forces the exit: after a reload it waits
until the session has settled once and a short grace has passed, so work that survived the
reload is counted first. While it waits (and if the session never settles) it stays in the normal
wait and resumes in place at reset.

If the terminal is Orca or herdr but no fresh omo-health daemon is running, it doesn't exit.
Relaunch in Orca or herdr also needs an omo-health version that supports park resume (its
`daemon.json` lists the `park-resume` capability); otherwise the session waits in place.
The session stays parked where it is and resumes in place at reset.

## Self-launch fallback

When the terminal is neither Orca nor herdr, it registers a one-shot scheduled task under
`\omo-keepalive\` that relaunches the session at reset. If it can't register the task, the
session stays parked in place instead. The relaunched session deletes the task; the task
doesn't delete itself. If the session never comes back, a task can be left over. Remove it with:

```powershell
Get-ScheduledTask -TaskPath \omo-keepalive\ | Unregister-ScheduledTask -Confirm:$false
```

## Per-session switch

`/keepalive off` and `/keepalive on` affect only the current session. The state lives in
`~/.omo/keepalive/control/<sid>.json`:

```json
{"v":1,"mode":"off"}
```

`/keepalive` shows the park state, usage bars and reset times.

## Commands

| Command | Does |
|---|---|
| `/keepalive` | Show the screen described above (`/keepalive status` does the same) |
| `/keepalive resume` | Lift the park and resume now. While still over threshold it does not re-park until the windows that were over at resume reset (you are deliberately spending the remaining quota; a window over threshold with an unknown reset time is not held); any other window crossing the threshold, `/keepalive park`, `off` then `on`, or a real limit error still parks |
| `/keepalive park` | Park in the session now, but only if the current usage already calls for a park. Otherwise (usage under the threshold, or no usage decision yet) it parks nothing and prints one Korean line saying so |
| `/keepalive off` / `on` | Turn off / on for this session |
| `/keepalive set` | Open the settings screen; outside the terminal UI, print the settings list |
| `/keepalive set <item> <value>` | Change one setting; item is the left column of the list. E.g. `set threshold 5h 95`, `set wait claude 3h` |

## Settings screen

Change the usage thresholds and per-provider wait times here.

Keys: `↑↓` move, `←→` change, `Enter`/`Space` next value, `r` restore default, `s` save, `q`/`Esc` close (press twice when there are unsaved changes).


## What it never does

- No token refresh.
- No fallback to another provider.
- No paid overage spill.
- No tools.

## Development

- Work in a git worktree on a branch and open a PR against `master`. Direct pushes to `master` are blocked; a PR merges only when the `test` check passes.
- Run the tests locally with `npm test` (`node --test`). The engine tests (`test/notice-request.test.mjs`, `test/senpi-store.test.mjs`) need an installed omo-ai (`bun add -g omo-ai`), and CI installs it too.
- To try a working copy in omo, `omo install C:/dev/omo/omo-keepalive` is fine for a quick check. Switch back to the git install afterwards.
- Live tests must not touch your real `~/.omo`, the running omo-health daemon or scheduled tasks. Point `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA` and `PI_CODING_AGENT_DIR` at a temp directory.
