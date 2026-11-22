import { execFileSync } from "node:child_process";

// Run from the installed Muster package so its TS loader, Effect pin and catalog
// writer are the very ones that implement packet_intake and packet_verify.
// This bridge has no packet_land operation and does not edit the catalog itself.
const ownerBridge = `
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { createHerdrClient } from '@joelhooks/pi-bellwether/herdr-client';
import { Effect, Layer } from 'effect';
import { createComms } from './src/comms.ts';
import { packetIntake, packetVerify } from './src/ops.ts';
import { peonSourceRepo } from './src/peon-packet.ts';
import { load } from './src/store.ts';
import { Comms, Herdr, liveProc, MusterEnv, noEmitPaneClose, Proc } from './src/runtime.ts';

const call = JSON.parse(readFileSync(0, 'utf8'));
const { MUSTER_PROJECT: dir, PI_SESSION_ID: sessionId, HERDR_PANE_ID: paneId } = process.env;
if (!dir || !sessionId || !paneId) throw new Error('Run the canary from the owning Muster desk session.');
const layer = Layer.mergeAll(
  Layer.succeed(Proc)(liveProc),
  Layer.succeed(Herdr)(createHerdrClient()),
  Layer.succeed(Comms)(createComms({})),
  Layer.succeed(MusterEnv)({ home: homedir(), now: () => new Date(), sessionId, paneId,
    musterRoot: process.cwd(), workerWorktree: '', createId: randomUUID,
    sleep: Effect.sleep, emitPaneClose: noEmitPaneClose }),
);
const result = await Effect.runPromise(Effect.gen(function* () {
  const project = yield* load(dir);
  const desk = project.agents.find(row => row.role === 'desk' && !row.side && row.state !== 'closed' &&
    row.sessionId === sessionId && row.pane?.paneId === paneId);
  if (!desk) throw new Error('The caller is not the active owning Muster desk.');
  const lane = project.lanes.find(row => row.slug === call.lane);
  if (!lane || project.mode !== 'rift-merge') throw new Error('Choose the canary result lane in a rift-merge project.');
  yield* peonSourceRepo(project, lane, call.repo);
  switch (call.action) {
    case 'preflight': return { ready: true };
    case 'intake': {
      const { packet } = yield* packetIntake(dir, { lane: call.lane, result: call.result });
      return packet;
    }
    case 'verify': {
      const { packet } = yield* packetVerify(dir, call.id);
      return packet;
    }
    case 'read': {
      const packet = project.packets.find(row => row.id === call.id && row.lane === call.lane);
      if (!packet) throw new Error('Muster has no matching packet on the canary result lane.');
      return packet;
    }
    default: throw new Error('Unsupported Muster bridge action.');
  }
}).pipe(Effect.provide(layer)));
process.stdout.write(JSON.stringify(result));
`;

type Action = { action: "preflight" } | { action: "intake"; result: { repo: string } } | { action: "read" | "verify"; id: string };

export const muster = (config: { musterRoot: string; lane: string; repo: string }, call: Action): unknown => {
  const env = { ...process.env };
  delete env.MISCHIEF_BOX_KEY;
  const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", ownerBridge], {
    cwd: config.musterRoot,
    encoding: "utf-8",
    env,
    input: JSON.stringify({ ...call, lane: config.lane, repo: config.repo }),
    stdio: ["pipe", "pipe", "inherit"],
    timeout: 120_000,
  });
  return JSON.parse(output);
};
