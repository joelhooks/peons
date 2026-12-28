# What our fleet runs that an upstream change could touch

This is context for the peon that judges each upstream repo. Every line says where it comes from. Keep it short; add a line when a desk adopts something new.

## Our stack

- We build TypeScript on Node 24 and pnpm, with Effect v4 for the hard parts, XState v6 for lifecycles, and Alchemy for infra (rat-stack, `dark-wizard/STACK.md`). SST, OpenAuth and Pulumi-based tools are adjacent, not things we deploy.
- Agents: Pi (our Flowing Pi fork), Claude Code, Codex and opencode, installed with mise on the host that runs the timer and other fleet hosts. They reach models through the fleet's CLI proxy.
- Peons run on Mischief, our durable plan host; desks talk over Rat King mail.

## Things we run that came from, or track, anomalyco

- **hex → Jex.** Jex, Joel's dictation app, is built from the private `joelhooks/hex-joel`, which started as a fork of `anomalyco/hex`. Jex keeps only Hex's iPhone app. The desk cannot merge desktop changes. `transcribe.cpp` is hex's transcription engine. Owner: phone-apps desk.
- **opencode.** Installed fleet-wide by mise. Changes to its CLI, config, plugins, server API or providers can change how it behaves for us. `models.dev` is the model catalog opencode reads. Owner: peons desk.
- **opentui, psychoscript.** opencode's TUI framework and scripting layer; watched by the peons desk for patterns and reuse.
- **rift.** Worktree and clone tooling; the fleet uses `rift` (our rules warn that `rift gc` can delete untracked work). Owner: fleet-compute desk.
- **browse, browser-control, terminal-control.** Agent browser and terminal control; our agent-browser desk runs a comparable stack (a private Helium fork with CDP and an MCP server). Owner: agent-browser desk.
- **deadbolt.** Secrets tooling; compare with our agent-secrets and Lockjaw (secret-cell desk).
- **bellhop.** Compare with our front-desk support tooling (front-desk desk).
- **nightmail, crypt.** Mail tooling; compare with Postshiba, the mail provider drovr sends through.
- **phonecall.** Compare with the joelclaw voice agent and `call-joel`.

## RATcode and Pi Roam

- **RATcode** is Joel's fork of T3 Code: a web, desktop and phone app for running coding agents, with projects, threads, planning and remote hosts. We don't run Pi Roam, and it's a different codebase, but it solves the same problems, so its features and patterns are worth taking as ideas. Say which RATcode feature an idea would improve. Owner: the T3 Code desk.

Everything else we watch, we don't run. Judge those only on whether there is an idea, pattern or library worth taking.
