// Keep the first turn and review rounds on the same delivery contract.
export const boxJob = (jobId: string, turn: string, task: string) => `Coding turn ${turn} in /work. Run date first. Write down the end time 15 minutes from now. Check date before every long step. The service cuts you off at 18 minutes and loses your last message.

${task}

Test the path real use takes, including the caller supplying any hand-injected value. Show a failing test on the real code, fix it and show the passing test. Plant a fault for each new condition, list any your tests miss and remove every fault. For a replaced check compare what it accepted and refused before and after. Flag mistakes in the brief and say what you're unsure about.

Keep caches, stores and TMPDIR under your home. Use corepack pnpm at the repo's pinned version. No private names, host names, secrets, push or identity changes.
Run quick checks on touched files. Leave exactly one commit on box/${jobId} directly on the original base (amend your own box commit for review rounds). Before long checks run:
git bundle create ~/packet.bundle <original-base-sha>..box/${jobId}
git bundle verify ~/packet.bundle
Then run long checks as time allows. If you change anything, repeat the commit and bundle steps.

Report the box branch tip as head. The desk checks that main contains it before closing.
Last message: at most 25 lines with changes, checks (including skips), faults and uncertainties. End with exactly one JSON line, no fence, using full lowercase IDs and one of pass, fail or skip per outcome:
{"turn":"${turn}","base":"<original-base-sha>","head":"<commit-sha>","bundleSha256":"<sha256 of ~/packet.bundle>","checks":[{"name":"<check>","outcome":"pass"}]}`;
