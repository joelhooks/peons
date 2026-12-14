// Friction a peon worked around: an optional list a peon may return beside its answer, so the desk
// that started the run can file it on the fleet issue board. A cell has no Rat King identity and no
// egress, so the peon only writes it down; the desk files it.
//
// Where it lives, so both artifact shapes keep working:
// - a JSON answer (a think template's verdict) carries a top-level "friction" key. Verdict schemas
//   decode structs and ignore keys they do not declare, so a verdict with friction still decodes,
//   and its quotes still verify.
// - any other answer (a {profile} route's free-form artifact) ends with one fenced block whose info
//   string is peon-friction, holding the same JSON array.
//
// Friction is advisory. A missing, malformed or oversized list is ignored, never a failed run.
import { Schema } from "effect";

import { isCompound, isFinal } from "./compile.ts";
import type { MischiefSubmission, StateNode } from "./compile.ts";

export const FRICTION_KEY = "friction";
export const FRICTION_FENCE = "peon-friction";
export const FRICTION_MAX = 3;

const Bounded = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max));

export const FrictionEntry = Schema.Struct({
  error: Bounded(500),
  thing: Bounded(120),
  workaround: Bounded(500),
});
export type FrictionEntry = typeof FrictionEntry.Type;

const decodeEntry = Schema.decodeUnknownOption(FrictionEntry);

const entriesOf = (list: unknown): readonly FrictionEntry[] => {
  if (!Array.isArray(list)) {return [];}
  const kept: FrictionEntry[] = [];
  for (const raw of list.slice(0, FRICTION_MAX)) {
    const entry = decodeEntry(raw);
    if (entry._tag === "Some" && entry.value.thing.trim() !== "" && entry.value.error.trim() !== "") {kept.push(entry.value);}
  }
  return kept;
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const FENCE = new RegExp(`(?:^|\\n)\`\`\`${FRICTION_FENCE}[ \\t]*\\n([\\s\\S]*?)\\n\`\`\`[ \\t]*(?:\\n|$)`, "gu");

// The friction a run doc carries, or [] when it carries none that decodes.
export const frictionOf = (doc: unknown): readonly FrictionEntry[] => {
  if (isRecord(doc)) {return entriesOf(doc[FRICTION_KEY]);}
  if (typeof doc !== "string") {return [];}
  const whole = parsed(doc);
  if (isRecord(whole)) {return entriesOf(whole[FRICTION_KEY]);}
  // The last fenced block wins: a peon quoting an example earlier in its answer is not reporting it.
  const blocks = [...doc.matchAll(FENCE)];
  const last = blocks.at(-1)?.[1];
  return last === undefined ? [] : entriesOf(parsed(last));
};

export const FRICTION_NOTE = [
  "If a tool, model, file or service broke while you worked and you got around it, you may say so for the fleet issue board.",
  `If your answer is one JSON object, add a top-level "${FRICTION_KEY}" array to it. Otherwise end your answer with one fenced block whose info string is ${FRICTION_FENCE}, holding that array.`,
  `Each entry is { "thing": "<what broke>", "error": "<the exact error>", "workaround": "<what you did instead>" }, at most ${FRICTION_MAX} entries.`,
  "Never put secrets, input docs or the brief in it. Leave it out when nothing broke.",
].join(" ");

type States = MischiefSubmission["machine"]["states"];

const noted = (states: States): States =>
  Object.fromEntries(Object.entries(states).map(([name, node]): [string, StateNode] => {
    if (isFinal(node)) {return [name, node];}
    if (isCompound(node)) {return [name, { ...node, states: noted(node.states) }];}
    const { step } = node.meta;
    return [name, step.kind === "think" ? { ...node, meta: { ...node.meta, step: { ...step, prompt: `${step.prompt}\n\n${FRICTION_NOTE}` } } } : node];
  }));

// Tells every think step of a peon_run plan how to report friction. Applied only where a plan is
// compiled per call (peon_run, peon_swarm): workflow definitions keep the plans they froze, so their
// digests never change under them.
export const withFrictionNote = (plan: MischiefSubmission): MischiefSubmission => ({ ...plan, machine: { ...plan.machine, states: noted(plan.machine.states) } });
