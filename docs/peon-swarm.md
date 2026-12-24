# Wide read-only swarms

`peon_swarm` accepts up to **512 jobs when every job resolves to OpenCode Go DeepSeek**. Use `workType: "skim"`, or `model: "deepseek"` on a read-only `skim`, `research`, `scan`, or `gather` profile. Pass source evidence as `docs`; DeepSeek cannot mount a checkout. A job with `docs` gets no web or GitHub tools, so gather live evidence in a first swarm of plain briefs. Use it to gather, locate, extract, or summarize, not for bug-finding, review, verdicts, councils, or customer copy.

Any other mix caps at **64 jobs** because Sol, Opus, and Luna share cliproxy with interactive agents. The cap applies to `briefs` and `jobs` combined, after job fields override shared defaults. The workflow v2 map limit is separate and still 64 leaves.

OpenCode Go admits about 300 requests per minute in the measured setup. A swarm of 500 jobs takes minutes, not seconds. Mischief queues thinks above the caller's share. Splitting a swarm across calls does not increase that share.

If submission is interrupted, repeat the same call with the same `swarmId` and jobs from the same desk and working directory. Peons records the run IDs before submitting and inspects each run before sending a new plan. A run stored by Mischief before a lost reply is not submitted again.

For more than 64 jobs, submission and `peon_status({ swarmId })` show counts and a short preview, with failures, refusals, and blocked jobs first. Tool details retain every `runId` and its result. In status, `missing` means Mischief has no stored run at that ID; a host-refused submission or an interrupted submission can leave it missing. Inspect a submitted run with `peon_status({ runId })`, or read its completed output with `peon_read({ runId })`.
