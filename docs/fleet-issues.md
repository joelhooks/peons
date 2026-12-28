# Fleet issues from peon runs

The fleet issue board (`fleet-issue --help`, board at brain.joelclaw.com/issues/) collects what breaks while agents work. A peon cell has no Rat King identity and no egress, by design, so it can't report for itself. The desk that started the run reports, as itself. The Pi extension does this for you through two hooks, both on the run-host port. Every tool that reaches Mischief goes through that port: `peon_run`, `peon_swarm`, `peon_status`, `peon_read`, `peon_verify`, `peon_answer` and `workflow_run`.

## Run failures

| What the desk sees | `--kind` | `--thing` | `--tag` |
|---|---|---|---|
| `HostFailure` from Mischief: 401, 403, 5xx, non-JSON, outside the schema, an undeclared error tag | `service` | `Mischief <capability>` | `peons`, `mischief` |
| `HostFailure`: the request never reached the worker | `service` | `Mischief <capability>` | `peons` |
| The desk identity lease failed (`IdentityUnavailable`) | `credential` | `peons desk identity` | `peons` |
| A run Mischief reports `failed`, `stuck` or `amendment-refused` | `service` | `peon <template@version>`, or `peon <work type>` for a profile route | `peons`, `mischief` |

`--error` is the exact error: the prompt's first line for a host failure, and Mischief's `failures[0].reason` for a failed run (or `run <status> at <state>`). `--doing` is `<tool> peon:<runId>`.

For HTTP 503 with `FleetDirectoryUnconfirmed` or `FleetAdmissionUnavailable`, the caller gets retry instructions immediately. The desk files once per session only if either code recurs at least 15 minutes after the first, with no successful Mischief call in between. The report includes the first failure time in `--doing`. No timer runs.

These are **not** filed, because they are the desk's own to fix:

- an automatic Pi session name without a desk, including a matching HTTP 401. Ask a desk to run the job or start a named session through Muster.
- every prompt refusal (`ParamsRefused`, `RouteRefused`, `ModelRefused`, `SwarmRefused`, `UnknownRun`, `HostUnset`, `DeskUnset` and the rest). They never reach the host port.
- a submit 422 (`PlanRefused`). It is almost always a reused `runId`, and the tool's `peon.refused` record already says what to fix.
- `aborted` (a deliberate stop) and `envelope-exceeded` (the desk's own budget).

## Friction a peon worked around

A peon may return an optional `friction` list: what broke and what it did instead. When a run is `done` (and not rejected), the desk files each entry with `--workaround`, `--tag peons --tag friction`, and `--doing "<tool> peon:<runId> (peon <name> worked around it)"`.

Each entry is:

```json
{ "thing": "<what broke, at most 120 chars>", "error": "<the exact error, at most 300>", "workaround": "<what it did instead, at most 300>" }
```

There are at most 3 entries (`FRICTION_MAX`). Extra entries, and entries that don't decode, are dropped. Friction is advisory: a missing or malformed list never fails a run.

Where it goes depends on the answer's shape:

- **A JSON answer** (a think template's verdict): add a top-level `"friction"` key. Verdict schemas ignore keys they don't declare, so the verdict still decodes, its quotes still verify, and the run is still `peon.done`.
- **Any other answer** (a `{profile}` route's free-form artifact): end it with one fenced block whose info string is `peon-friction`, holding the JSON array. The block must be the answer's last non-whitespace content: a block followed by more text, even another code block, is not read, so a quoted example never files a report.

The desk reads friction while the tool result returns, so the scan is bounded and never scales with the doc. A JSON answer is parsed for its `friction` key only when it is at most 256 KiB of characters (`JSON_SCAN_MAX`). The fence is looked for only in the last 8 KiB (`FENCE_SCAN_MAX`), so a friction block that starts earlier than that is ignored.

````markdown
The answer…

```peon-friction
[{ "thing": "ripgrep in the cell", "error": "rg: command not found", "workaround": "used grep -R" }]
```
````

The desk reads friction from the run's output doc and from each workflow step's doc. Decoding lives in `src/friction.ts` (`frictionOf`).

### For peon authors

`peon_run` and `peon_swarm` append a short note to every think step's prompt that tells the model about friction (`FRICTION_NOTE`). It goes on the compiled plan, not into the template, so template digests and frozen records don't change.

Workflow definitions keep the plans they froze, so `workflow_define` and v2 compositions don't get the note: adding it would change a stored digest. A workflow step reports friction only if its template's own prompt asks for it. To get that, say it in the template's `prompt.md` (a new template version) using the shape above. Never ask a peon to put secrets, input docs or the brief in friction.

## Shared rules

- **Optional.** If `fleet-issue` isn't on PATH, or a call exits nonzero or times out (30 s), that is logged once per session to `~/.local/state/peons/fleet-issue.log`. The tool's answer is never changed or delayed: nothing waits on the CLI.
- **Throttled.** The same thing plus the same error files at most once per Pi session (reset on `session_start`). The key is the text actually sent, after bounding (thing 120 characters, error 1000), so two errors that differ only past the bound count as one. A session files at most 20 reports (`SESSION_CAP`); the cap is logged once when hit. The board's store dedupes across sessions into a count.
- **As the desk.** `--as` is the session's `RATKING_NAME` (else `PEONS_DESK`). When `fleet-issue --help` lists `--for`, the report also carries `--for peon:<runId>`; the run id is always in `--doing`.
- **Safe.** Reports carry ids, statuses, names and error text only, never doc contents or the brief. Every value is passed as `--flag=value`, so text starting with `-` is never read as a flag. `fleet-issue` scans for secrets before anything leaves the host. Mischief's raw failure reasons and the first line of a `HostFailure` do go to the board: they are our own diagnostics, the board is private, and the CLI's credential scan runs on every report. Friction fields are short and capped, and peon authors are told never to include input text; the CLI scan is the backstop there too.

Tests use a fake `fleet-issue` on PATH that records its argv (`test/fleet-issue.test.ts`). Nothing in the suite files a real report.
