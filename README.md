# peons

Cheap agents on celld. A **peon** is any cheap pi-durable agent running on celld. A peon **can** be made from a template, and this repo holds the templates. A **template** is warmed once with everything a job needs, frozen at its ready point, and forked per request, so each fork starts warm. A templated peon is one fork: one request in, one artifact out. Other peons are started cold or kept running, without a template.

Arrows (`templates/arrows-svg/v1`) is peon #1, a templated one: one themed request in, one Quiver Arrow 2 SVG out.

## Rules

- **Schema first, DDD.** Every value that crosses a boundary has an Effect Schema, and is decoded where it enters: jobs, ledger lines, provider replies and templates. There are no `as T` casts on untrusted input. Domain words are `template`, `peon`, `ready point`, `digest`, `artifact`, `refusal` and `ledger`.
- **Pure decisions, effectful edges.** Spend, artifacts and theming are pure functions over values. `bin/` holds composition roots that read facts, ask the decisions, do the IO and append what happened.
- **Facts, not state.** The spend ledger is append-only. "Calls used" is a projection of it.
- **Refuse before spending.** Anything that can refuse (the model, the references) is checked before a call is reserved.
- **Arrow 2 or later only.** The client refuses older Arrow models.
- **Content is identity.** A template's digest is its identity. `name@version` is a pointer that moves.

## Boundaries

| Context | Owns | Does not own |
|---|---|---|
| **peons** (this repo) | Template specs, warm context, tool code, the canonical template-node schema | Running agents, mail |
| **Mischief** (`pi-durable/desk`) | Template lifecycle (warm, freeze, revalidate), forks, runs, the prefix digest | Addresses, catalog content |
| **Rat King** (`rats-nest/rats-nest-desk`) | Names, keys, sub-addresses and routes with a TTL, delivery | What a peon or sidecar *is* |
| **agent-graph** (`agent-graph/desk`) | Graph records and learning which template works | Template content |
| **Muster** | v0 only: forking a warmed Pi on one Mac | The long-term runtime |

## Use

```sh
pnpm install
pnpm test
node bin/digest.ts templates/arrows-svg/v1          # the template's digest
node bin/arrow.ts generate job.json --out runs/x     # one paid Quiver call
node bin/peon-compile.ts templates/change-review/v3 request.json > body.json   # a think peon's submitPlan body, or its refusal
```

Think peons (`change-review`, `investigation`) are one Mischief think each: the template's rules are seeded as a doc, the caller's docs are checked against the template's declared inputs, and the verdict comes back as one JSON doc. `compile` refuses before anything is spent (`MissingInput`, `UnknownInput`, `InputTooLarge`, `EventNotAccepted`, `TemplateMismatch`). The catalog of generic peons is `catalog.json`.

`bin/arrow.ts` leases `quiver_api_key` from agent-secrets and enforces a call cap (`PEON_QUIVER_CALL_CAP`, default 10, set by Joel) from `~/.local/state/peons/quiver-ledger.jsonl`.

### The Pi extension

The `pi` key loads `extensions/pi`. A desk runs a peon in one call, or builds a workflow from peon steps, on a Mischief host. Every tool refuses with a 4-line prompt (`Tag`, `Accepted`, `Fix`, `Debug`). The run tools do not send mail, archive, push, deploy or start a timer. To inspect a run, use `peon_status`; to schedule a durable check, use the watch tools below.

| Tool | What it does |
|---|---|
| `peon_catalog` | Lists the `catalog.json` peons (kind, model, cell-ready, and whether a think template makes them runnable, with its digest), tool peons outside the catalog (`arrows-svg`), and the work-type routes from `routing.json`. |
| `peon_run` | `{ workType }` or `{ peon: "<template>@<version>" }`, with a `brief` (plus optional `docs`) or an `event`, and optional `base`, `scope` and `runId`. A `{profile}` route compiles here as one think step; a `{peon}` route or template target compiles through `src/think-template.ts`, and its body must decode as a Mischief submission (no `version`: Mischief stamps it). The route is frozen in, then the run is submitted. A think run is `peon.done` only when its verdict doc decodes with the template's verdict schema. A submit 422 comes back as `peon.refused` with Mischief's errors. Idempotent on `runId`: an existing run returns its record. With no `runId`, it uses a digest of the request. |
| `peon_swarm` | Up to 64 peons per call, or 512 if all resolve to DeepSeek. Local checks run before any submission. A body refusal affects only its job; a caller or host failure stops further submissions. `{ briefs: ["...", "..."] }` runs each brief as a `research` peon (Luna, read-only think). Add a shared `workType` or `peon`, plus `docs`, `base`, `scope` or `model`. `jobs: [...]` (each shaped like `peon_run`) still works, and a job's own fields win. Run ids are `<swarmId>-<index>`, so a repeat call starts nothing twice. The fleet default for read-only fan-out. |
| `peon_abort` | Finally stop one run with `{ runId, reason? }`, including a workflow leaf, or queued swarm runs with `{ swarmId, reason? }`. Add `running: true` to request stops for started swarm runs too. Documents stay readable; already-ended runs are harmless no-ops. |
| `peon_status` | A run's record (`running`, `peon.done`, `peon.blocked`, `peon.failed`, `peon.refused`), its Mischief state and its doc sizes. It never returns doc contents. |
| `peon_read` | Reads a finished run's output from the calling desk, with SHA-256 and byte count. Pass `doc` to read a different run doc. |
| `peon_answer` | `{ runId, messageId, answer }`. An ask's reply goes to `deliverReply`; a judge escalation (`announce:<key>#<n>`, choices in the blocked record) goes to `answerRun` with one of its choices. Nothing is sent unless the run awaits exactly that message. |
| `peon_verify` | Checks a run's artifact doc, or a file by `path`, against a claimed `sha256`. A think verdict also runs `verifyQuotes`: every quote must be an exact substring of the doc it cites. Failures name sources and positions, never quotes. Commits go to `packet_verify`. |
| `workflow_define` | Compiles a `peons.workflow.v1` definition into one Mischief plan and writes `.peons/workflows/<id>/v<version>.json`. A step is `{ id, kind: "peon", template \| workType, input: { text, from?, docs? }, gate?: "verify" \| "owner-approve", check?, failurePolicy?: "stop" }`. A `{profile}` step lists what it reads in `from`; a templated step maps each declared template input to `"input"` or an earlier step id in `docs`, and its docs are renamed per step so two steps on one template never collide. Routes freeze at define time. A version, once written, never changes. |
| `workflow_run` | `{ workflow: <path>, runId, brief \| event }`. Submits the stored plan as one run, idempotent on `runId`. Answer an owner-approve gate with `peon_answer`. |

A run in a model call may not acknowledge `peon_abort` within 15 seconds and may still finish normally. `AbortUnconfirmed` means no stop is confirmed: failures include their reason, while timeouts or nonfinal replies mean you should check later with `peon_status`. Reasons are cut at 200 characters; blank reasons use a fixed default. Swarm answers count stops, ended runs, runs left running, never-submitted runs, and uncertain or uncheckable runs, with up to three counted failure reasons.

`peon_run`, `peon_swarm` and `workflow_run` refuse a `brief` or `docs` value ending in a Pi read or bash truncation notice. In codemode, `tools.bash({ command: "cat <file>" })` returns up to 1 MB whole; check `truncated` before using `output`. `tools.read` cuts at 50 KB or 2,000 lines. For larger files, page with `offset` and `limit` or split the source into docs, then compare the combined byte count with `wc -c`. Remove the final notice line only for an intentional excerpt. Check each file before joining: a notice in the middle can be a quote.

`workflow_define` also accepts [composed v2 workflows](docs/workflow-v2.md): peon and digest-pinned v1 workflow leaves, maps over batches, and code-only gather. V2 `workflow_run` omits `runId`; it reconciles observed attempts, writes a manifest before submitting, and starts only missing attempts. Re-call after leaves settle. Input digests and bound profiles join each attempt id, and failures stop retrying at the attempt cap (default 2).

#### Cheap read-only gathering

The `review` and `investigation` routes use `change-review@3` and `investigation@2` (Opus 5.6 high). Review versions 1 and 2 and investigation version 1 are retired: read existing runs or replay by explicit run ID. Previously defined workflows keep their frozen plans. `work`, `bugfix`, `refactor`, `ui` and `feature` pin Opus 5.6 high by default.

For review, pass the pinned change as `docs.subject`. Check quoted violations and run proposed steps before blocking. If the failure doesn't reproduce, treat it as a finding. For `needs-evidence`, run the named checks and decide without another review. For a second and final round, include the first blockers and your results in `docs.previous` and identify what changed. Proven faults still block.

`opus` means Opus 5.6 for thinks and checkouts. Pin either with `claude-opus-5-5` or `claude-opus-5-6`; both exact names work for both. Checkouts accept Opus or `sol`; drovr is Opus only. Both versions cost the same.

New `{profile}` routes that select Opus run at `high` or `xhigh`, including checkout defaults and workflow steps. Levels below `high` rise to `high`; `max` becomes `xhigh`. Templates keep their pins. Retrying a run or swarm returns its original profile. Running an existing workflow reuses its frozen plan, even at `medium`; define a new version to apply the rule.

Use `peon_swarm({ workType: "skim", briefs, docs })` to gather, summarize, locate callers, or map code. You can also pass `model: "deepseek"` on a `skim`, `research`, `scan`, or `gather` profile in `peon_run`, a swarm job, or a workflow peon step (including a v2 map task). Templates keep their pinned models. Workflow definitions freeze the chosen profile; `workflow_run` does not override it.

In the Dec 10, 2026 bake-off (64 blind pairs judged by Sol), DeepSeek scored 3.78 for accuracy vs Luna's 4.53; Luna won 36 pairs and DeepSeek won 27. DeepSeek found callers better even on summaries, but lost 4–12 on error handling and 4–12 on bug-finding. Use it for breadth, not bug-finding, review, judging, councils, or writing customer text. It may read customer data, never secrets.

The route is provisional and needs Mischief's OpenCode Go provider enabled. It uses DeepSeek V4.1 Flash at `low`, the lowest supported reasoning level; the gateway drops `medium`. The provider cannot mount a workspace. Pass source evidence in `docs`, not `checkout`.

#### Research tools and docs

Only listed desks can submit plans with web or GitHub tools. If Mischief refuses a plain brief for that reason, Peons retries default grants once without tools, under the same run ID, and tells you. This applies per swarm job. An explicit nonempty `tools` list never falls back: ask your desk to run it, pass evidence as `docs` instead of requesting tools, or opt out with `tools: []`. A checkout still needs a listed desk.

Mischief withholds research tools from any run submitted with docs, so private text in a doc can't reach a search query. That includes docs Peons writes itself. So:

- A research run on a `{profile}` route with a plain brief submits no docs. Its brief goes straight into the prompt, and its frozen record goes in the plan's `goal`, which Mischief never sends to a model. When a report has no `peon-frozen` doc, the tools fetch the record with `readRun`. A caller that Mischief grants `inspectRun` but not `readRun` gets the same `FrozenRouteMissing` refusal as for a run with no record.
- With caller docs, an event or a template, default tools are dropped and the result says so. Tools named in `tools` are refused before anything is submitted. Run the research first without docs, then pass its findings as a doc to a second run.
- A brief that holds `{{docs.<name>}}` text is submitted as a doc, without research tools, because Mischief would fill it in as a template.
- A checkout job still plans a separate evidence step before the shell-only one, but it seeds docs, so that step gets no web or GitHub tools. The result says so.

#### Host, identity and desk name

The run tools need a host, an identity and a desk name. A fleet desk needs no env beyond its `RATKING_NAME`:

- `MISCHIEF_HOST`: the worker origin, like `http://host:port/`. When it's unset, the tools read `mischiefHost` from `~/.config/peons/config.json` (`PEONS_CONFIG` overrides the path). The address is private: it lives in that machine file, never in this repo.
- `researchTools` in the same config is `"on"` or `"off"`, and defaults to `"off"`. Set it to `"on"` only when the selected Mischief worker has `MISCHIEF_PEON_TOOLS=on`. With it on, `peon_run` and `peon_swarm` grant read-only web and GitHub tools to research, gather, scan and skim jobs by default. `tools: []` opts out; a nonempty `tools` list replaces the defaults. With it off, no live tools are granted, even when requested. Only a plain brief gets the tools; see [Research tools and docs](#research-tools-and-docs). The older `peonTools` key is ignored: Pis still running older code read it, and they submit docs that make Mischief withhold the tools.
- Set optional `paused` in the same config to a reason such as `"Mischief update, back by 3 PM PT"` for a planned pause; an empty value means not paused. `MISCHIEF_HOST` still overrides the configured host and its pause.
- `PEONS_IDENTITY_SECRET`: the agent-secrets name of the desk's Rat King identity. Every call is signed with that identity's DID. When it's unset, it follows Lockjaw's fleet naming, `rat_king_fleet_agent_<project>.<row>_identity`, from the desk name.
- `PEONS_DESK`: the desk's Rat King name. When it's unset, the tools fall back to `RATKING_NAME`.

`MISCHIEF_AUDIENCE` overrides the default worker audience. `retry-once-on:<tag>` is refused until Mischief can route a step failure by tag.

`pnpm check:pi` type-checks `extensions/` against the installed Pi (`PI_CODING_AGENT_DIR` first, then the `pi` launcher on PATH, then global npm). For a pinned launcher, including one behind a mise shim, it checks the sibling candidate’s `BUILD` and package version instead of falling back to another build. `PiUnfound` lists the version and paths checked. The gate is `tsc -p . && pnpm test && pnpm check:pi`.

### Fleet issues

The desk files what breaks in its peon runs on the fleet issue board through `fleet-issue`, as itself (`--as` its `RATKING_NAME`), because a cell has no identity or egress. Mischief host failures and runs that end `failed`, `stuck` or `amendment-refused` are filed in the background. Desk mistakes (prompt refusals, a submit 422) are not. A done run's optional `friction` list, the faults a peon worked around, is filed too: a top-level `"friction"` key in a JSON verdict, or a final `peon-friction` fenced block in free text. Without the CLI nothing changes; a failure is logged once per session, and the same thing plus error files once per session. Reports carry ids, statuses and error text, never docs or the brief. See [docs/fleet-issues.md](docs/fleet-issues.md), which also covers how peon authors return friction.

### Durable watches

`watch_arm({ requestId, kind, condition, intervalSeconds, timeoutSeconds, notify, message, label })` schedules an allowlisted HTTPS GET or a Mischief box peon lifecycle check (`spawnPeon`), not a run check. A `peon` condition takes a box `peonId` (at most 40 characters) and box states, not `"done"`. For run completion, poll `peon_status({ runId })` with an `until` watch in this session, or with `host_watch` if it must survive a restart. Use `kind: "once"` or `"repeat"` and an interval of at least 60 seconds. `notify.to` wakes up to four recipients; `notify.cc` delivers quietly. Keep URLs and messages free of secrets and private session context. `watch_list({ owner?, target? })` filters by caller DID or recipient. `watch_status({ watchId })` shows the last check, cursor, evidence, and firings. The owner or Switchboard can stop checks with `watch_cancel` or `watch_complete`, both taking `{ watchId, requestId }`. Reuse the same request ID and inputs on a retry.

`watch_arm({ fromUntil: "<id>" })` moves an active, unfired pi-until watch. Pi recognizes these exact shell forms without running them:

- `[ "$(curl -s -o /dev/null -w '%{http_code}' https://status.example.com/health)" = 200 ]`
- `shitrat checks owner/repo <commit-sha> | grep -q 'ci.*completed'` (matches the exact check name `ci` against GitHub's check-runs API, not a successful conclusion or a private repo credential)
- `inspectPeon <peon-id> | jq -e '.state == "idle" and .pending == null'` (`peon_status <peon-id>` is also recognized; a workflow run ID is not a peon ID)

Local file, pane and process predicates can't move to Mischief; move those with `host_watch` (below). Watches with immediate or pending wakes or session-only context references stay in pi-until. Supply `timeoutSeconds` if the session watch has no expiry. The tool observes new watch starts and reads restored definitions from pi-until's suspension entries without editing them; `/reload` journals an active watch if no definition is available. Mischief must acknowledge the arm before Pi cancels the local watch. If cancellation is unconfirmed, inspect both watches before retrying or cancelling either one.

### Host watches

Pick the tool by what the check needs:

- `watch_arm` handles HTTP status, JSON and body checks and box peon lifecycle (`spawnPeon`), not runs. Mischief runs it.
- `host_watch` handles shell commands, ssh checks, local files, cursor scripts and plain cadences. A systemd user timer on the desk's host runs it, so it survives Pi restarts, logout and reboot (lingering is on).

`host_watch({ action: "arm", summary, message, intervalSeconds | onCalendar, condition?, host?, cwd?, fire?, kind?, dedupe?, dedupeOn?, to?, cc?, quiet?, timeoutSeconds? })` keeps state under `~/.local/state/host-watch/<id>/` (mode 0600) and writes `hostwatch-<id>.service` and `.timer` to `~/.config/systemd/user/`. The units run an immutable copy of the runner at `~/.local/share/host-watch/runner-<sha>/` under `/usr/bin/node` (or the mise shim when there is no system node; node 22.18 or newer), so a watch doesn't depend on the checkout that armed it or on a mise version that a prune removes. Paths reach the service through an `EnvironmentFile`, and a value that would need quoting is refused rather than quoted.

- Every timer is one `OnCalendar` trigger with `Persistent=true`, so a missed run catches up after a reboot and `status` shows the next run. `intervalSeconds` must repeat evenly within an hour or a day: 60, 120, 180, 240, 300, 360, 600, 720, 900, 1200, 1800, 3600, 7200, 10800, 14400, 21600, 28800, 43200 or 86400. The calendar is anchored, in UTC, at the time the watch was armed; a daily watch armed at 07:36 PT runs at 15:36 UTC every day. Use `onCalendar` for anything else.

- `condition` runs under bash with a timeout (`checkTimeoutSeconds`, default 60). On new watches, `$HOSTWATCH_STATE_DIR` belongs to the condition alone, so it can keep a cursor in `state.json`. Empty that folder if needed, but don't delete it: without it, the check gets the watch's own folder again. With `host`, the runner doesn't set `$HOSTWATCH_STATE_DIR` for the remote command. Watches armed before this change still share the folder after `refresh`: the runner owns `state.json`, `definition.json`, `log.jsonl`, `unit.env` and `lock`. Without a condition, the watch is a plain cadence that mails every interval, so a desk's sweep timer survives even when the sweep itself needs the desk.
- `host` runs the condition as `ssh -o BatchMode=yes <host> <condition>`. Keys stay on this host, and mail is sent from here. At arm time, `localhost`, `127.0.0.1`, `::1` and the exact short or full machine name (case-insensitive) run locally. An explicit `user@` must match the runner user exactly, otherwise the check uses ssh, except that a different user at `::1` is refused for compatibility with older runners. The arm reply notes local execution and the saved definition omits `host`. Cancel and re-arm existing self-targeted watches to change where they run. `cwd` must be absolute and is refused for remote checks; a `cwd` that no longer exists fails the check (exit 127) instead of running it elsewhere.
- `fire` is `success` (exit 0, the default), `failure` (nonzero or timeout, for liveness checks) or `always` (heartbeat). `kind: "once"` disables the watch after its first fire.
- For `fire: "success"`, three consecutive crashes (exit 126, 127, 129–192, signal or timeout) wake only the owner. Over ssh, exit 255 with a sign-in refusal or failed host key verification counts as a crash. Other ssh 255 results (including connection timeouts) count toward a full day of failures, even when mixed with crashes. Run `host-watch refresh <id>` for existing remote watches to get earlier refusal warnings. Other results, including local 255, reset the streak. Warnings are at least 24 hours apart. If another outage qualifies sooner, the owner hears about it on the first failing check after that interval. `list` and `status` show when the failures started and how many ran in a row. The first answer sends a quiet recovery note if the owner was alerted. A normal fire goes first. Notices use only spare delivery slots and retries. An answer cancels an unsent warning, and ending the watch drops outstanding notices. Notices never count as fires. As before, every nonmatching check resets dedupe, including a crash.
- By default a repeat dedupes by outcome, so a second item stays silent while the first still matches. With a repeat condition, `dedupeOn: "output"` mails again when the full captured output changes (ignoring trailing whitespace). It compares stdout and stderr together, so a new warning on stderr triggers mail even if the check still passes. Print only sorted item keys: a clock or counter makes every tick mail. `fire: "always"` and `dedupe: false` mail on every matching tick.
- Each recipient is its own send. If a send fails, the watch keeps checking. That route is eligible for retry on the next tick. Further retries back off from 10 minutes to 2 hours. Queued mail waits for Rat King's delivery record. The watch replaces at most one alarm per tick. A timeout or signal can mean both copies arrive.
- `status` shows stuck alarms and their last errors. After 24 hours the watch records the loss and a repeat can alarm again if the check still matches. At `timeoutSeconds` the owner gets one expiry notice. It wakes them if the last check of a deduped condition matched, even on a one-shot watch or when the alarm never went out. Expired and one-shot watches stop checking but keep their timers until outstanding mail lands or retries end.
- Every value goes to `ratking send` as `--flag=value`, so a message that starts with `-` (a markdown list) is never read as a flag.
- Mail signs as `owner` (default: this session's Rat King name) through `ratking send --as`. Rat King refuses a send from a name to itself, so mail addressed to the owner signs as a fixed relay: `peons/hostwatch` for `peons/desk`, `peons/desk` for everyone else. A caller can't choose the relay. A relay-signed alarm says that replies reach the relay, not the watch. A relay only ever mails the owner and never carries cc; cc rides on an owner-signed message, or gets its own quiet owner-signed copy. Only `peons/desk` and `switchboard` may set `cc` (at most 8) or arm, cancel, refresh or read status for another owner. `list` shows a desk its own watches in full and other desks' watches as id, owner, label and next run only, never their condition, message or pending mail.
- A tick holds an exclusive `flock` on the watch's `lock` file for its whole run. A second tick that finds it held does nothing; `cancel` and `refresh` wait for it, and an aborted wait (an interrupted tool call, or SIGTERM or SIGINT on the CLI) stops the wait and changes nothing. The kernel drops the lock when the holder dies, so a crash or reboot leaves nothing stale. Node has no flock binding, so the lock is a `flock(1)` child. On SIGTERM or SIGINT (a reboot, `systemctl stop`, `TimeoutStartSec`), every signal, not just the first, stops the tick: its check and sends are killed at once, and the lock child goes only after them. A check we killed is never an outcome, so nothing is decided, saved or mailed; a delivery that had already landed is still recorded so it isn't sent twice. If the lock child dies while a tick holds it, the tick does the same, and `cancel` and `refresh` change nothing.
- The mail carries the exit code and the last 12 lines or 2 KB of output. If any of the output looks like a credential, the evidence is withheld; secrets are never sent. Arm refuses a summary, message, label, condition, host or cwd that looks like one (`*_TOKEN=`, `*_SECRET=`, `*_PASSWORD=`, `*_API_KEY=`, Basic or Bearer auth, URL credentials, private keys); reference it as `$NAME` (upper case) or `${name}` instead. `curl` or `wget` with `-u user:pass` (attached or with an empty user too), a URL password, and a value that only starts with `$`, such as `$2b$10$…`, count as credentials. These don't: "Basic authentication failed", `basic /path`, `PWD=/…`, `docker run -u 1000:1000`, keys that point at a secret (`SECRET_NAME=`, `API_KEY_FILE=`, `TOKEN_PATH=`), token counts, and a `$NAME` reference followed by `;`, `)`, `|` or `&`.

`host_watch({ action: "arm", fromUntil: "<id>" })` moves a live pi-until watch. It keeps the condition, cwd, interval and instruction (the instruction becomes the mail body). The remaining expiry carries over unless `timeoutSeconds` replaces it; pi-until forces an expiry on recurring watches, and a host watch needs none. A recurring gate mails on every passing tick, an until watch mails once, and a notify wake becomes a quiet mail. An interval that isn't on the supported list rounds up to the next one, and the reply says so. An interval over a day is refused, because a calendar timer can't repeat every N days evenly; arm it with `onCalendar`. An omitted or relative cwd resolves against the session's cwd, and `~` and `~/` expand to the home directory, as pi-until does. The session copy is cancelled only after the host watch is armed, and only when no wake is pending; a recurring watch that has already delivered is cancelled too, because the host watch now owns its cadence. The same tool also takes `list`, `status` and `cancel`.

#### Use host-watch outside Pi

On each Linux host, link the installed package once. Pulling updates in that checkout updates the command. Don't link to a `runner-<sha>` directory: each timer keeps its own pinned runner.

```sh
mkdir -p ~/.local/bin
ln -s ~/.local/share/pi-packages/peons/bin/host-watch ~/.local/bin/host-watch
```

With `~/.local/bin` on PATH, run `host-watch help`. The launcher needs Node 22.18 or newer. Set `HOSTWATCH_NODE` to pin an executable; otherwise it checks the system Node, the mise shim and PATH.

The CLI uses `PEONS_DESK` first, then `RATKING_NAME`. An inherited name might belong to the parent desk, not your thread. Check your own name with `ratking whoami --json` (in T3 this can enroll the thread). For example, with `jq`:

```sh
name=$(ratking whoami --json | jq -er 'select(.key.held) | .name') &&
PEONS_DESK="$name" host-watch arm <<JSON
{"owner":"$name","summary":"Report ready","message":"Read ~/report.ready","condition":"test -f ~/report.ready","intervalSeconds":60,"kind":"once"}
JSON
```

A T3 thread can wake on non-quiet mail when its relay is listening and wakes are enabled. A standalone Claude or Codex session may have a send-only name. In that case add `"to":["your-project/listening-desk"]` with a real recipient who can act. If Rat King can't confirm your own identity, ask a listening desk to arm the watch instead.

For operators only: a shell with neither name must set `HOST_WATCH_OPERATOR=1` to act as an operator, who may act for anyone.

Use the same `PEONS_DESK` for `host-watch list`, `status <id>`, `cancel <id>` and `refresh <id>`. `refresh` rewrites an active watch's units onto the current runner and keeps its state. `run` is what the timer calls and takes no caller. The caller checks prevent accidental use of another desk's name, not deliberate impersonation by the same Unix user.

### Reading a peon's output

When `peon_status` reports `peon.done`, call `peon_read({ runId: "…" })` to read the output named in the frozen run. To read another doc from the same run, pass its name as `doc`. If the name is wrong, the refusal lists the available names without showing their contents. A desk cannot read another desk's runs or read a run that is still in progress.

The result gives the full doc's SHA-256 and UTF-8 byte count. A think verdict leads with the quote check, followed by a short verdict view without evidence quotes and the raw doc. For a doc over 60 KiB, the tool returns a UTF-8 preview and writes the full text under `.peons/out/<runId>/<doc>` in the desk's working directory. Run IDs with path separators are encoded as a single directory name. The export never overwrites a file; if one already exists, read it or move it aside before retrying.

### Running a box matrix

Use the [box-swarm runner](scripts/box-swarm/README.md) when each test cell needs its own Mischief box. It runs bounded concurrent cells, saves results and evidence under `runs/box-swarm/`, and skips completed cells on rerun. `peon_swarm` is for read-only think peons.

## Layout

```
src/template-node.ts      canonical template-node schema (moved from agent-graph-desk)
src/quiver.ts             Quiver REST client: prepare (can refuse) and send (paid)
src/spend.ts              ledger schema and the spend decision
src/artifact.ts           ArrowArtifact values
src/themify.ts            light and dark post-step (from Piper's pipeline)
bin/arrow.ts              the peon's paid tool
bin/digest.ts             template digest
src/contract.ts           the one peon contract: request, queue records, artifacts, catalog
src/think-template.ts     think templates: load, digest, compile to one Mischief think
src/verdicts.ts           output schemas for think peons
bin/peon-compile.ts       request in, submitPlan body or refusal out
catalog.json              ranked generic peons (peons.catalog.v1)
src/compile.ts            {profile} route → one-think Mischief plan; workflows; the derived Mischief plan schema and checks
src/run-report.ts         Mischief run report → contract handle or record
src/workflow.ts           v1 workflow definition → one Mischief plan
host-watch/core.ts        host watch decisions: define, one tick, dedupe, evidence, units (pure)
host-watch/cli.ts         host watch IO: state files, systemd user units, ratking send, the CLI
src/workflow-v2.ts        composed workflows → pure reconcile, map/gather, attempt ids
extensions/pi/            the Pi tools, the run-host port, the live signed adapter and check:pi
templates/<name>/v<n>/    template.json, warmup/, references/
```
