// host-watch core: the pure half of a durable shell-condition watch. No IO here.
// cli.ts owns files, locks, systemd and mail; this file decides what one tick does.
// Dependency-free on purpose: arm copies this file and cli.ts to an immutable install
// directory that the systemd units point at, so a watch outlives the checkout that armed it.

import { createHash } from "node:crypto";

export const FIRES = ["success", "failure", "always"] as const;
export type Fire = typeof FIRES[number];
export type Kind = "once" | "repeat";
export type Status = "active" | "done" | "expired" | "cancelled";

export interface Definition {
  readonly v: 1;
  readonly id: string;
  readonly label: string;
  /** The Rat King name the mail signs as (`ratking send --as`), and who may cancel it. */
  readonly owner: string;
  /** Signs mail addressed to the owner itself (Rat King refuses self-sends). Fixed by RELAYS, never chosen by a caller. */
  readonly relay: string;
  readonly to: readonly string[];
  readonly cc: readonly string[];
  readonly quiet: boolean;
  /** Shell command; exit status decides. Absent means a plain cadence that always mails. */
  readonly condition?: string;
  /** Run the condition over `ssh -o BatchMode=yes <host>`. Mail still sends locally. */
  readonly host?: string;
  readonly cwd?: string;
  readonly checkTimeoutSeconds: number;
  /** Fence the condition with the host's worker scope ($HOSTWATCH_SCOPE). */
  readonly heavy: boolean;
  readonly fire: Fire;
  readonly kind: Kind;
  /** Suppress repeated matches, by outcome unless output comparison is requested. */
  readonly dedupe: boolean;
  readonly dedupeOn?: "output";
  readonly intervalSeconds?: number;
  readonly onCalendar?: string;
  /** First check right after arming ("now") or at the first scheduled time. */
  readonly first: "now" | "afterInterval";
  readonly expiresAt?: string;
  readonly summary: string;
  readonly message: string;
  readonly createdAt: string;
  readonly source?: { readonly fromUntil: string; readonly session: string };
}

export interface CheckResult {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly output: string;
}

interface CheckFailure {
  readonly kind: "crash" | "ssh" | "mixed";
  /** Three latches eligibility until the check answers, even during cooldown. */
  readonly crashes?: number;
  readonly since: string;
  readonly count: number;
  readonly told: boolean;
}

export interface Mail {
  // Older runners only understand fire and expired. Keep notices on their
  // owner-only route in awaiting, never in their terminal pending field.
  readonly kind: "fire" | "expired";
  readonly notice?: "failing" | "recovered";
  readonly stillMatching?: true;
  /** Travels with pending fire mail until settle commits the match. */
  readonly outputHash?: string;
  readonly summary: string;
  readonly body: string;
}

/** One `ratking send`. Its key records delivery so a retry never re-sends what already landed. */
export interface Delivery {
  readonly key: string;
  readonly signer: string;
  readonly to: string;
  readonly cc: readonly string[];
  readonly quiet: boolean;
}

// Bound retained mail during an outage, but never strand an expiry behind fires.
// Rotate four lookups per tick so hung commands don't consume a minute probe.
export const FIRE_SLOTS = 12;
export const MAX_LOOKUPS = 4;
export const GIVE_UP_MS = 24 * 60 * 60_000;
export const backoffMs = (attempts: number) => Math.min(120, 10 * 2 ** attempts) * 60_000;
export const LOOKUP_SECONDS = 3;
export const GRACE_MS = 120_000;

export interface Awaiting {
  readonly key: string;
  // No id: either a known retry between attempts or an unreadable send.
  readonly id: string | null;
  readonly ambiguous: boolean;
  readonly firstDropped?: boolean;
  readonly lastError?: string;
  readonly attempts: number;
  readonly nextAttemptAt: number;
  readonly deliverBy: string;
  readonly firedAt: string;
  readonly mail: Mail;
}

/** Routes handed off, including those now tracked in awaiting. */
export interface Pending { readonly firedAt?: string; readonly mail: Mail; readonly delivered: readonly string[] }

export interface State {
  readonly status: Status;
  readonly ticks: number;
  readonly fires: number;
  /** Dedupe cursor: the outcome last mailed, reset by a non-matching check. */
  readonly lastOutputHash?: string;
  readonly lastOutcome: "match" | "nomatch" | null;
  readonly lastCheck: { readonly at: string; readonly exitCode: number | null; readonly timedOut: boolean; readonly matched: boolean } | null;
  readonly lastFireAt: string | null;
  /** Mail still being handed off, including routes already owned by Rat King. */
  readonly pending: Pending | null;
  readonly awaiting?: readonly Awaiting[];
  readonly checkFailure?: CheckFailure | undefined;
  readonly lastWarningAt?: string;
  readonly pendingNotice?: Mail | undefined;
  /** A later successful send cannot clear a lost alarm. */
  readonly deliveryLoss?: string;
  readonly lastSendError: string | null;
  readonly endedAt: string | null;
}

export const initialState: State = {
  endedAt: null, fires: 0, lastCheck: null, lastFireAt: null, lastOutcome: null, lastSendError: null, pending: null, status: "active", ticks: 0,
};

// ---------- validation ----------

export const ID = /^[a-z0-9][a-z0-9-]{2,47}$/u;
export const NAME = /^[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)?$/u;
const HOST = /^(?:[A-Za-z0-9_.-]+@)?[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/u;
const CALENDAR = /^[\w ,:*./~-]{1,128}$/u;
export const MIN_INTERVAL = 60;
export const MAX_CC = 8;

export interface ArmRequest {
  readonly id?: string | undefined;
  readonly label?: string | undefined;
  readonly owner: string;
  readonly to?: readonly string[] | undefined;
  readonly cc?: readonly string[] | undefined;
  readonly quiet?: boolean | undefined;
  readonly condition?: string | undefined;
  readonly host?: string | undefined;
  readonly cwd?: string | undefined;
  readonly checkTimeoutSeconds?: number | undefined;
  readonly heavy?: boolean | undefined;
  readonly fire?: Fire | undefined;
  readonly kind?: Kind | undefined;
  readonly dedupe?: boolean | undefined;
  readonly dedupeOn?: "output" | undefined;
  readonly intervalSeconds?: number | undefined;
  readonly onCalendar?: string | undefined;
  readonly first?: "now" | "afterInterval" | undefined;
  readonly timeoutSeconds?: number | undefined;
  readonly summary: string;
  readonly message: string;
  readonly source?: { readonly fromUntil: string; readonly session: string } | undefined;
}

export class RefusedError extends Error {
  readonly fix: string;
  constructor(why: string, fix: string) {
    super(why);
    this.name = "RefusedError";
    this.fix = fix;
  }
}

/** The caller may not do this for that owner (or has no caller identity at all). */
export class NotAllowedError extends RefusedError {
  constructor(why: string, fix: string) {
    super(why, fix);
    this.name = "NotAllowedError";
  }
}

const refuse = (why: string, fix: string): never => {throw new RefusedError(why, fix);};

const positiveInt = (value: number | undefined, name: string, min = 1) => {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < min)) {refuse(`${name} must be an integer of at least ${min}`, `pass ${name} >= ${min}`);}
  return value;
};

const names = (list: readonly string[] | undefined, field: string) => {
  const out = [...new Set(list)];
  for (const name of out) {
    if (!NAME.test(name) || name.length > 128) {refuse(`${field} has "${name}", which is not a Rat King name`, "use names like peons/desk");}
    if (name === "joel-phone") {refuse("watch mail does not go through the phone's notification policy", "address a desk; use message_shitrat for approved phone notifications");}
  }
  return out;
};

// ---------- relays ----------

/**
 * Who signs an owner's mail to itself. Rat King refuses a send from a name to that same name, so
 * some other name must sign it. The pairs are fixed here; a caller can never pick a relay. A relay
 * only ever signs mail addressed to the owner, and never carries cc, so it cannot reach a third party.
 */
export const DEFAULT_RELAY = "peons/desk";
export const RELAYS: Readonly<Record<string, string>> = { "peons/desk": "peons/hostwatch" };
export const relayFor = (owner: string) => RELAYS[owner] ?? DEFAULT_RELAY;

/** Desks that may arm, cancel or inspect host watches for another owner. */
export const PRIVILEGED: ReadonlySet<string> = new Set(["peons/desk", "switchboard"]);
export const mayActAs = (caller: string, owner: string) => caller === owner || PRIVILEGED.has(caller);

/** Who signs the mail to one recipient: the owner, or its relay when the owner mails itself. */
export const signerFor = (def: Pick<Definition, "owner" | "relay">, recipient: string) => recipient === def.owner ? def.relay : def.owner;

export const randomId = (bytes: Uint8Array) => `hw-${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 10)}`;

const recipients = (request: ArmRequest) => {
  if (!NAME.test(request.owner)) {refuse(`owner "${request.owner}" is not a Rat King name`, "pass the desk's own Rat King name as owner");}
  const to = names(request.to ?? [request.owner], "to");
  const cc = names(request.cc, "cc").filter((name) => !to.includes(name) && name !== request.owner);
  if (to.length === 0) {refuse("no recipient in to", "put at least one Rat King name in to (default: the owner)");}
  if (to.length > 4) {refuse("more than four names in to", "keep to at most four names; put quiet recipients in cc");}
  if (cc.length > MAX_CC) {refuse(`more than ${MAX_CC} names in cc`, `keep cc at most ${MAX_CC} names`);}
  const relay = relayFor(request.owner);
  if (relay === request.owner) {refuse(`${request.owner} has no relay to sign its self-mail`, "add a pair to RELAYS in host-watch/core.ts");}
  return { cc, relay, to };
};

interface LocalIdentity { readonly hostname: string; readonly username: string }

const isLocal = (destination: string, local: LocalIdentity) => {
  const at = destination.lastIndexOf("@");
  if (at !== -1 && destination.slice(0, at) !== local.username) {return false;}
  const name = destination.slice(at + 1).toLowerCase();
  const full = local.hostname.toLowerCase();
  return ["localhost", "127.0.0.1", "::1", full, full.split(".")[0]].includes(name);
};

const remoteHost = (host: string | undefined, local?: LocalIdentity) => {
  // Resolve local destinations first: older runners cannot read ::1 in a saved definition.
  const remote = host !== undefined && local !== undefined && isLocal(host, local) ? undefined : host;
  if (remote !== undefined && (!HOST.test(remote) || remote.startsWith("-"))) {refuse(`host "${remote}" is not an ssh destination`, "pass a host alias or user@host");}
  return remote;
};

const check = (request: ArmRequest, local?: LocalIdentity) => {
  const condition = request.condition?.trim();
  if (condition === "") {refuse("condition is empty", "omit condition for a plain cadence, or pass a shell command");}
  const { host } = request;
  const remote = remoteHost(host, local);
  if (host !== undefined && condition === undefined) {refuse("host given without a condition", "add a condition, or drop host");}
  if (remote !== undefined && request.cwd !== undefined) {refuse("cwd does not apply to a remote check", "drop cwd and cd inside the condition");}
  if (request.cwd !== undefined && !request.cwd.startsWith("/")) {refuse("cwd must be an absolute path", "pass an absolute cwd");}
  const fire = request.fire ?? "success";
  if (!FIRES.includes(fire)) {refuse(`fire "${fire}" is not one of ${FIRES.join(", ")}`, "pass fire: success, failure or always");}
  const checkTimeoutSeconds = positiveInt(request.checkTimeoutSeconds, "checkTimeoutSeconds") ?? 60;
  if (checkTimeoutSeconds > 3600) {refuse("checkTimeoutSeconds is over an hour", "keep a check under 3600 seconds");}
  return { checkTimeoutSeconds, condition, fire, host: remote };
};

// ---------- schedule ----------

const MINUTE_STEPS = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60];
const HOUR_STEPS = [1, 2, 3, 4, 6, 8, 12, 24];
/** Intervals a calendar timer can repeat exactly: divisors of an hour in minutes, or of a day in hours. */
export const SUPPORTED_INTERVALS = [...new Set([...MINUTE_STEPS.map((step) => step * 60), ...HOUR_STEPS.map((step) => step * 3600)])].toSorted((a, b) => a - b);
/** The supported intervals on either side of a value, for a refusal that says what to use instead. */
export const nearestIntervals = (seconds: number) => {
  const below = SUPPORTED_INTERVALS.findLast((each) => each < seconds);
  const above = SUPPORTED_INTERVALS.find((each) => each > seconds);
  return [below, above].filter((each) => each !== undefined).map((each) => `${each}`).join(" or ");
};
/**
 * The smallest supported interval at or above the one asked for (pi-until allows any interval).
 * undefined above a day: a calendar timer can't repeat every N days evenly, and rounding down would
 * run the watch more often than asked.
 */
export const roundInterval = (seconds: number): number | undefined => SUPPORTED_INTERVALS.find((each) => each >= seconds);

const schedule = (request: ArmRequest, now: number) => {
  const interval = positiveInt(request.intervalSeconds, "intervalSeconds", MIN_INTERVAL);
  if (interval !== undefined && !SUPPORTED_INTERVALS.includes(interval)) {refuse(`intervalSeconds ${interval} does not repeat evenly within an hour or a day`, `use ${nearestIntervals(interval)}, or onCalendar for anything else (supported: ${SUPPORTED_INTERVALS.join(", ")})`);}
  const calendar = request.onCalendar?.trim();
  if (calendar !== undefined && !CALENDAR.test(calendar)) {refuse("onCalendar has characters a systemd calendar spec does not use", "pass a spec such as 2026-12-07 09:00:00 or Mon *-*-* 08:00");}
  if ((interval === undefined) === (calendar === undefined)) {refuse("exactly one of intervalSeconds or onCalendar is required", "pass intervalSeconds (>= 60) for a repeating check, or onCalendar for a clock gate");}
  const timeout = positiveInt(request.timeoutSeconds, "timeoutSeconds");
  return {
    ...(interval === undefined ? {} : { intervalSeconds: interval }),
    ...(calendar === undefined ? {} : { onCalendar: calendar }),
    ...(timeout === undefined ? {} : { expiresAt: new Date(now + timeout * 1000).toISOString() }),
  };
};

const two = (value: number) => String(value).padStart(2, "0");
/**
 * A calendar spec, in UTC, that repeats every intervalSeconds from the watch's creation time.
 * Calendar timers have one trigger (so a reload or a refresh cannot make two diverge), report their
 * next run, and with Persistent=true catch up once after a reboot instead of skipping an interval.
 */
export const intervalCalendar = (intervalSeconds: number, anchorIso: string) => {
  const anchor = new Date(anchorIso);
  const [hour, minute, second] = [anchor.getUTCHours(), anchor.getUTCMinutes(), anchor.getUTCSeconds()];
  if (intervalSeconds % 3600 === 0 && HOUR_STEPS.includes(intervalSeconds / 3600)) {
    const step = intervalSeconds / 3600;
    return step === 24 ? `*-*-* ${two(hour)}:${two(minute)}:${two(second)} UTC` : `*-*-* ${two(hour % step)}/${step}:${two(minute)}:${two(second)} UTC`;
  }
  const step = intervalSeconds / 60;
  if (!MINUTE_STEPS.includes(step)) {return refuse(`intervalSeconds ${intervalSeconds} has no calendar form`, `use one of ${SUPPORTED_INTERVALS.join(", ")}`);}
  return step === 60 ? `*-*-* *:${two(minute)}:${two(second)} UTC` : `*-*-* *:${two(minute % step)}/${step}:${two(second)} UTC`;
};

export const calendarOf = (def: Definition) => def.onCalendar ?? intervalCalendar(def.intervalSeconds ?? 3600, def.createdAt);

// ---------- credential scan ----------

const CREDENTIAL = [
  /-----BEGIN [A-Z ]*PRIVATE KEY[A-Z ]*-----/u,
  /\b(?:sk|rk)-(?:live-|test-|proj-|ant-)?[A-Za-z0-9_-]{20,}/u,
  /\bgh[opsur]_[A-Za-z0-9]{30,}/u,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/u,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/u,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/u,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/iu,
  /\bAGE-SECRET-KEY-1[0-9A-Z]{20,}/u,
];

/** Only $NAME (upper case, the env-var convention) and ${name} are references; $uperSecret or $2b$10$… are literals. */
const REFERENCE = /^(?:\$[A-Z_][A-Z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\})$/u;
const literal = (value: string | undefined) => value !== undefined && value !== "" && !REFERENCE.test(value);

/** Keys that name where a secret lives, or count tokens, rather than holding one: SECRET_NAME, API_KEY_FILE, secretName, tokenCount, total_tokens, tokenizer. */
const NOT_A_SECRET_KEY = /(?:[_-]?(?:name|file|path|dir|count|type|ttl|len|length|limit|url|uri)|[_-]id|Id|tokens|tokeni[sz]er[a-z0-9_]*)$/iu;
/** A Basic auth token is base64: a digit, + or =, or mixed case inside a word. Paths ("/usr/bin", "scripts/check") and English words are not. */
const base64ish = (token: string) => !token.startsWith("/") && (/[0-9+=]/u.test(token) || /[a-z][A-Z]/u.test(token));

// A value runs to whitespace, a quote or shell punctuation, so `TOKEN=$MY_TOKEN;` is still a reference.
const VALUE = String.raw`(?<value>[^\s"';)|&]+)`;

/** Patterns that need a look at what they captured before they count. */
const VALUED: readonly (readonly [RegExp, (groups: Readonly<Record<string, string | undefined>>) => boolean])[] = [
  // A secret-named key with a value: password=…, STRIPE_SECRET=…, DB_PASSWORD: …, MY_API_KEY=…. `pwd` is left out: PWD= is a directory.
  [
    new RegExp(String.raw`(?<key>[A-Za-z0-9_]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)[A-Za-z0-9_]*)["']?\s*[:=]\s*["']?${VALUE}`, "giu"),
    ({ key = "", value }) => !NOT_A_SECRET_KEY.test(key) && (value?.length ?? 0) >= 8 && literal(value),
  ],
  // curl or wget with -u user:pass, -uuser:pass, --user user:pass or --user=user:pass. The user may be empty (-u :apikey).
  [
    new RegExp(String.raw`\b(?:curl|wget)\b[^\n;|&]*?\s(?:-u\s*|--user[=\s]\s*)["']?[^\s"':]*:${VALUE}`, "gu"),
    ({ value }) => literal(value),
  ],
  // A URL with a password in it, the user possibly empty (https://:apikey@host).
  [
    /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]*:(?<value>[^\s/@"']+)@/giu,
    ({ value }) => literal(value),
  ],
  [
    /\bbasic\s+(?<value>[A-Za-z0-9+/]{12,}={0,2})/giu,
    ({ value = "" }) => base64ish(value),
  ],
];

export const looksLikeCredential = (text: string) =>
  CREDENTIAL.some((pattern) => pattern.test(text))
  || VALUED.some(([pattern, counts]) => [...text.matchAll(pattern)].some((match) => counts(match.groups ?? {})));

const scanned = (request: ArmRequest) => {
  // Everything that reaches mail, a unit file, status output or the state directory.
  const fields: readonly (readonly [string, string | undefined])[] = [
    ["summary", request.summary], ["message", request.message], ["label", request.label],
    ["condition", request.condition], ["host", request.host], ["cwd", request.cwd],
  ];
  for (const [name, text] of fields) {
    if (text !== undefined && looksLikeCredential(text)) {refuse(`${name} looks like it carries a credential`, "read the secret at run time (a secret-store name or an env file), never inline the value");}
  }
};

/** The tail of the check output: at most 12 lines and 2 KB, withheld whole if any of it looks like a credential. */
export const evidence = (output: string): string => {
  if (looksLikeCredential(output)) {return "[evidence withheld: the output matched a credential pattern]";}
  const lines = output.replaceAll(/\r\n?/gu, "\n").replace(/\n+$/u, "").split("\n");
  const tail = lines.slice(-12).join("\n");
  const bytes = new TextEncoder().encode(tail);
  if (bytes.length <= 2048) {return tail;}
  return new TextDecoder().decode(bytes.subarray(-2048)).replace(/^\uFFFD+/u, "");
};

const words = (request: ArmRequest, id: string) => {
  const summary = request.summary.trim();
  if (summary === "" || summary.length > 280) {refuse("summary must be 1–280 characters", "write a one-line subject for the mail");}
  if (request.message.length > 20_000) {refuse("message is over 20,000 characters", "shorten the message; point at a file instead");}
  const label = (request.label ?? summary).replaceAll(/\s+/gu, " ").trim().slice(0, 256);
  return { label: label === "" ? id : label, message: request.message, summary };
};

/** Turn an arm request into a stored definition, or throw RefusedError with the next call. */
export const define = (request: ArmRequest, now: number, fallbackId: string, local?: LocalIdentity): Definition => {
  const id = request.id ?? fallbackId;
  if (!ID.test(id)) {refuse(`id "${id}" must match ${ID.source}`, "pick a lowercase id of 3–48 characters, or omit it");}
  scanned(request);
  const { condition, host, ...checked } = check(request, local);
  if (request.dedupeOn !== undefined && (condition === undefined || request.kind === "once" || checked.fire === "always" || request.dedupe === false)) {
    refuse("dedupeOn needs a repeat condition that suppresses duplicate matches", "drop dedupeOn or use a condition with kind: repeat, fire: success or failure, and dedupe: true");
  }
  return {
    ...recipients(request), ...checked, ...schedule(request, now), ...words(request, id),
    createdAt: new Date(now).toISOString(),
    dedupe: request.dedupe ?? true,
    ...(request.dedupeOn === undefined ? {} : { dedupeOn: request.dedupeOn }),
    first: request.first ?? (condition === undefined ? "afterInterval" : "now"),
    heavy: request.heavy ?? false, id, kind: request.kind ?? "repeat",
    owner: request.owner, quiet: request.quiet ?? false, v: 1,
    ...(condition === undefined ? {} : { condition }),
    ...(host === undefined ? {} : { host }),
    ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
    ...(request.source === undefined ? {} : { source: request.source }),
  };
};

// ---------- boundary parsing ----------

type Fields = Readonly<Record<string, unknown>>;
const isFields = (raw: unknown): raw is Fields => typeof raw === "object" && raw !== null && !Array.isArray(raw);
const field = <T>(raw: Fields, key: string, is: (value: unknown) => value is T, expected: string): T | undefined => {
  const value = raw[key];
  if (value === undefined) {return value;}
  if (!is(value)) {return refuse(`${key} must be ${expected}`, `fix ${key} in the request`);}
  return value;
};
const isString = (value: unknown): value is string => typeof value === "string";
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
const isStrings = (value: unknown): value is readonly string[] => Array.isArray(value) && value.every(isString);
const oneOf = <const T extends string>(options: readonly T[]) => (value: unknown): value is T => typeof value === "string" && options.some((option) => option === value);
const isSource = (value: unknown): value is { readonly fromUntil: string; readonly session: string } => isFields(value) && isString(value.fromUntil) && isString(value.session);
const optional = (raw: Fields, key: string, is: (value: unknown) => boolean) => raw[key] === undefined || is(raw[key]);

const ARM_KEYS = new Set(["cc", "checkTimeoutSeconds", "condition", "cwd", "dedupe", "dedupeOn", "fire", "first", "heavy", "host", "id", "intervalSeconds", "kind", "label", "message", "onCalendar", "owner", "quiet", "source", "summary", "timeoutSeconds", "to"]);

/** Parse an untrusted arm request (CLI JSON). Types only; define() checks values. */
export const armRequestFrom = (raw: unknown): ArmRequest => {
  if (!isFields(raw)) {return refuse("the request is not a JSON object", "pass { owner, summary, message, intervalSeconds | onCalendar, ... }");}
  const unknown = Object.keys(raw).filter((key) => !ARM_KEYS.has(key));
  if (unknown.length > 0) {return refuse(`unknown request fields: ${unknown.join(", ")}`, "drop them; relays are fixed per owner and cannot be chosen");}
  const owner = field(raw, "owner", isString, "a Rat King name");
  const summary = field(raw, "summary", isString, "a string");
  const message = field(raw, "message", isString, "a string");
  if (owner === undefined || summary === undefined || message === undefined) {return refuse("owner, summary and message are required", "add them to the request");}
  return {
    cc: field(raw, "cc", isStrings, "a list of names"), checkTimeoutSeconds: field(raw, "checkTimeoutSeconds", isNumber, "a number"),
    condition: field(raw, "condition", isString, "a shell command"), cwd: field(raw, "cwd", isString, "a path"),
    dedupe: field(raw, "dedupe", isBoolean, "a boolean"), dedupeOn: field(raw, "dedupeOn", oneOf(["output"]), "output"),
    fire: field(raw, "fire", oneOf(FIRES), FIRES.join(" | ")),
    first: field(raw, "first", oneOf(["now", "afterInterval"]), "now | afterInterval"), heavy: field(raw, "heavy", isBoolean, "a boolean"),
    host: field(raw, "host", isString, "an ssh destination"), id: field(raw, "id", isString, "a string"),
    intervalSeconds: field(raw, "intervalSeconds", isNumber, "a number"), kind: field(raw, "kind", oneOf(["once", "repeat"]), "once | repeat"),
    label: field(raw, "label", isString, "a string"), message, onCalendar: field(raw, "onCalendar", isString, "a calendar spec"),
    owner, quiet: field(raw, "quiet", isBoolean, "a boolean"), source: field(raw, "source", isSource, "{ fromUntil, session }"),
    summary, timeoutSeconds: field(raw, "timeoutSeconds", isNumber, "a number"), to: field(raw, "to", isStrings, "a list of names"),
  };
};

const isHash = (value: unknown) => isString(value) && /^[a-f0-9]{64}$/u.test(value);
const isMail = (value: unknown): value is Mail => isFields(value) && oneOf(["fire", "expired"])(value.kind) && isString(value.summary) && isString(value.body)
  && optional(value, "outputHash", isHash)
  && (value.stillMatching === undefined || (value.stillMatching === true && value.kind === "expired" && value.notice === undefined))
  && (value.notice === undefined || (value.kind === "expired" && oneOf(["failing", "recovered"])(value.notice)));
const isPending = (value: unknown): value is Pending => isFields(value) && isMail(value.mail) && value.mail.notice === undefined && isStrings(value.delivered) && optional(value, "firedAt", isDate);
const isPositive = (value: unknown) => isNumber(value) && value > 0;
const isNames = (value: unknown): value is readonly string[] => isStrings(value) && value.every((name) => NAME.test(name));
const isDate = (value: unknown) => isString(value) && Number.isFinite(Date.parse(value));
const isCheckFailure = (value: unknown) => isFields(value) && oneOf(["crash", "ssh", "mixed"])(value.kind) && isDate(value.since)
  && optional(value, "crashes", (n) => isNumber(n) && Number.isInteger(n) && n >= 0 && n <= 3)
  && isPositive(value.count) && Number.isSafeInteger(value.count) && isBoolean(value.told);
const isNotice = (value: unknown) => isMail(value) && value.notice !== undefined;
const isAwaiting = (raw: unknown) => Array.isArray(raw) && raw.length <= FIRE_SLOTS + 1 && raw.every((item: unknown) =>
  isFields(item) && isString(item.key) && isMail(item.mail) && isDate(item.firedAt) && isDate(item.deliverBy)
  && (item.id === null || isReceiptId(item.id)) && isBoolean(item.ambiguous) && optional(item, "firstDropped", isBoolean) && optional(item, "lastError", isString)
  && isNumber(item.attempts) && Number.isSafeInteger(item.attempts) && item.attempts >= 0 && isNumber(item.nextAttemptAt) && Number.isFinite(new Date(item.nextAttemptAt).getTime()));

const isReceiptId = (value: unknown): value is string => isString(value) && /^[a-zA-Z0-9_-]{1,256}$/u.test(value) && !value.startsWith("-");

const documentOf = (text: string): Fields | null => {
  try {
    const raw: unknown = JSON.parse(text);
    return isFields(raw) ? raw : null;
  } catch {return null;}
};

export const sendReceipt = (text: string) => {
  const doc = documentOf(text);
  if (doc?.command !== "send" || doc.ok !== true) {return null;}
  const { queued } = doc;
  if (queued === undefined) {return isFields(doc.delivered) && isReceiptId(doc.delivered.id) ? "admitted" : null;}
  if (!isFields(queued) || !isReceiptId(queued.id) || !isString(queued.deliverBy) || !isDate(queued.deliverBy)) {return null;}
  return { deliverBy: queued.deliverBy, id: queued.id };
};

export const deliveryReceipt = (text: string, id: string) => {
  const doc = documentOf(text);
  if (doc?.id !== id || doc.ok === false) {return "unavailable";}
  if (doc.state === "failed") {return doc.code === "Uncertain" ? "uncertain" : "failed";}
  return oneOf(["queued", "delivered", "unknown"])(doc.state) ? doc.state : "unavailable";
};

export const retryPlan = (item: Awaiting, outcome: ReturnType<typeof deliveryReceipt>, now: number, replaced: boolean) => {
  if (outcome === "delivered") {return "landed";}
  const exhausted = now >= Date.parse(item.firedAt) + GIVE_UP_MS;
  if (!exhausted && outcome !== "failed" && outcome !== "uncertain" && now < Date.parse(item.deliverBy) + GRACE_MS) {return "wait";}
  if (item.ambiguous && item.attempts > 0) {return "unconfirmed";}
  if (!item.ambiguous && exhausted) {return "giveUp";}
  return now < item.nextAttemptAt || replaced ? "defer" : "send";
};

const isLastCheck = (value: unknown) => isFields(value) && isDate(value.at) && (value.exitCode === null || isNumber(value.exitCode)) && isBoolean(value.timedOut) && isBoolean(value.matched);

/** Stored files are ours, but a hand edit or a newer runner must not be trusted blindly. */
const hasNames = (raw: Readonly<Record<string, unknown>>) =>
  raw.v === 1 && isString(raw.id) && ID.test(raw.id) && isString(raw.label) && isString(raw.owner) && NAME.test(raw.owner)
  && isString(raw.relay) && NAME.test(raw.relay) && raw.relay !== raw.owner && isNames(raw.to) && raw.to.length > 0 && isNames(raw.cc);
const hasSettings = (raw: Readonly<Record<string, unknown>>) =>
  isBoolean(raw.quiet) && isBoolean(raw.heavy) && isBoolean(raw.dedupe) && isPositive(raw.checkTimeoutSeconds)
  && isString(raw.summary) && isString(raw.message) && isDate(raw.createdAt) && oneOf(FIRES)(raw.fire) && oneOf(["once", "repeat"])(raw.kind)
  && optional(raw, "dedupeOn", oneOf(["output"])) && oneOf(["now", "afterInterval"])(raw.first);
const hasSchedule = (raw: Readonly<Record<string, unknown>>) =>
  optional(raw, "condition", isString) && optional(raw, "host", (value) => isString(value) && HOST.test(value) && !value.startsWith("-"))
  && optional(raw, "cwd", (value) => isString(value) && value.startsWith("/")) && optional(raw, "expiresAt", isDate)
  && optional(raw, "intervalSeconds", (value) => isNumber(value) && SUPPORTED_INTERVALS.includes(value)) && optional(raw, "onCalendar", (value) => isString(value) && CALENDAR.test(value))
  && (raw.intervalSeconds === undefined) !== (raw.onCalendar === undefined);
export const isDefinition = (raw: unknown): raw is Definition => isFields(raw) && hasNames(raw) && hasSettings(raw) && hasSchedule(raw);

const hasValidHealth = (raw: Fields) => optional(raw, "checkFailure", isCheckFailure)
  && optional(raw, "lastWarningAt", isDate) && optional(raw, "pendingNotice", isNotice);

export const isState = (raw: unknown): raw is State =>
  isFields(raw) && oneOf(["active", "done", "expired", "cancelled"])(raw.status) && isNumber(raw.ticks) && isNumber(raw.fires)
  && (raw.lastOutcome === null || oneOf(["match", "nomatch"])(raw.lastOutcome)) && (raw.pending === null || isPending(raw.pending))
  && hasValidHealth(raw) && optional(raw, "lastOutputHash", isHash)
  && optional(raw, "awaiting", isAwaiting) && optional(raw, "deliveryLoss", isString)
  && (raw.lastFireAt === null || isString(raw.lastFireAt)) && (raw.lastSendError === null || isString(raw.lastSendError))
  && (raw.endedAt === null || isString(raw.endedAt)) && (raw.lastCheck === null || isLastCheck(raw.lastCheck));

/** State written by the first runner kept pending as a bare Mail; it becomes a Pending with nothing delivered yet. */
export const migrateState = (raw: unknown): unknown => (isFields(raw) && isMail(raw.pending) ? { ...raw, pending: { delivered: [], mail: raw.pending } } : raw);

// ---------- the command a check runs ----------

export interface Placement {
  readonly shell: string;
  readonly ssh: string;
  readonly scope?: string | undefined;
}

/** argv for one check. The condition is one opaque argument, never spliced into another command line. */
export const checkArgv = (def: Definition, place: Placement): readonly string[] => {
  if (def.condition === undefined) {return [];}
  const inner = def.host === undefined
    ? [place.shell, "-c", def.condition]
    : [place.ssh, "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "--", def.host, def.condition];
  if (!def.heavy) {return inner;}
  if (place.scope === undefined) {throw new RefusedError("heavy is set but this host has no worker scope", "drop heavy, or set HOSTWATCH_SCOPE to the host's fencing wrapper");}
  return [place.scope, "--name", "hostwatch", "--", ...inner];
};

// ---------- mail ----------

export const matches = (def: Definition, result: CheckResult | null) => {
  if (def.condition === undefined || result === null || def.fire === "always") {return true;}
  const ok = result.exitCode === 0 && !result.timedOut;
  return def.fire === "success" ? ok : !ok;
};

const outcomeLine = (result: CheckResult, def: Definition) => {
  const where = def.host === undefined ? "" : ` on ${def.host}`;
  if (result.timedOut) {return `Check timed out after ${def.checkTimeoutSeconds}s${where}.`;}
  return `Check exited ${result.exitCode ?? "by signal"}${where}.`;
};

export const footer = (def: Definition, host: string, at: string) =>
  `— host-watch ${def.id} (${def.label}) for ${def.owner}, on ${host} at ${at}. Status: host_watch({ action: "status", id: "${def.id}" }). Stop: host_watch({ action: "cancel", id: "${def.id}" }).`;

const checkEvidence = (result: CheckResult, def: Definition) => {
  const shown = evidence(result.output);
  return shown === "" ? outcomeLine(result, def) : `${outcomeLine(result, def)} Output tail:\n\`\`\`\n${shown}\n\`\`\``;
};

export const fireMail = (def: Definition, result: CheckResult | null, host: string, at: string): Mail => {
  const parts = [def.message.trim()];
  if (result !== null) {parts.push(checkEvidence(result, def));}
  parts.push(footer(def, host, at));
  return { body: parts.filter((part) => part !== "").join("\n\n"), kind: "fire", summary: def.summary };
};

const checkEnding = (last: State["lastCheck"]) => {
  if (last === null) {return "";}
  if (last.timedOut) {return "timed out";}
  return last.exitCode === null ? "ended by signal" : `exited ${last.exitCode}`;
};

const dedupes = (def: Definition) => def.dedupe && def.fire !== "always" && def.condition !== undefined;

const expiryPrefix = (never: boolean, stillMatching: boolean) => {
  if (stillMatching) {return "Watch expired while still matching: ";}
  return never ? "Watch expired without firing: " : "Watch expired: ";
};

export const expiryMail = (def: Definition, state: State, host: string, at: string): Mail => {
  const never = state.fires === 0;
  const last = state.lastCheck;
  const ending = checkEnding(last);
  const stillMatching = def.kind === "repeat" && dedupes(def) && !never && state.lastOutcome === "match" && state.lastFireAt !== null;
  const prefix = expiryPrefix(never, stillMatching);
  const suffix = never && last !== null ? ` (last check ${ending})` : "";
  const summary = prefix + def.label.slice(0, 280 - prefix.length - suffix.length) + suffix;
  const sentences = [
    `Host watch ${def.id} (${def.label}) passed its expiry ${def.expiresAt ?? ""} and is now disabled.`,
    never ? `It never fired in ${state.ticks} ${state.ticks === 1 ? "tick" : "ticks"}.` : `It fired ${state.fires} time(s) in ${state.ticks} tick(s).`,
  ];
  if (last !== null) {
    sentences.push(`The last check at ${last.at} ${ending}.`);
    if (never && def.condition !== undefined && def.fire === "success" && (last.timedOut || (last.exitCode ?? 0) >= 2)) {
      sentences.push("If every check ended this way, the condition may be broken rather than waiting; run the condition by hand.");
    }
  }
  if (stillMatching) {
    const unchanged = def.dedupeOn ?? "outcome";
    sentences.push(`It was still matching at the last check. It has been silent since ${state.lastFireAt}, because the ${unchanged} didn't change.`);
  }
  return { body: [sentences.join(" "), footer(def, host, at)].join("\n\n"), kind: "expired", ...(stillMatching ? { stillMatching } : {}), summary };
};

/**
 * The sends one mail needs. Each `to` gets its own message: signed by the owner, or by the relay
 * when it goes to the owner. cc rides only on an owner-signed message, so a relay never reaches a
 * third party; with no owner-signed message, each cc gets its own quiet owner-signed copy.
 * Expiry goes only to the owner and wakes only for a still-matching deduped repeat.
 */
const one = (signer: string, to: string, cc: readonly string[], quiet: boolean): Delivery => ({ cc, key: `${signer}>${to}`, quiet, signer, to });
export const deliveries = (def: Definition, mail: Mail): readonly Delivery[] => {
  if (mail.kind === "expired") {return [one(def.relay, def.owner, [], mail.notice !== "failing" && mail.stillMatching !== true)];}
  const ownerSigned = def.to.findIndex((to) => to !== def.owner);
  const sends = def.to.map((to, index) => one(signerFor(def, to), to, index === ownerSigned ? def.cc : [], def.quiet));
  return ownerSigned === -1 ? [...sends, ...def.cc.map((cc) => one(def.owner, cc, [], true))] : sends;
};

// Under the tick lock, only this pending mail can create new routes. A replacement
// consumes its own slot, so this reservation survives partial sends and restarts.
export const alarms = (state: State) => (state.awaiting ?? []).filter((item) => item.mail.notice === undefined);

export const hasRoom = (def: Definition, state: State, mail: Mail) => {
  const used = mail.notice === undefined ? alarms(state).length : (state.awaiting?.length ?? 0);
  const expiry = mail.kind === "expired" && mail.notice === undefined;
  return used + deliveries(def, mail).length <= FIRE_SLOTS + (expiry ? 1 : 0);
};

// A lost warning reopens only its own outage. Keep the daily cooldown.
export const noticeLost = (state: State, item: Awaiting): State => {
  const failure = state.checkFailure;
  if (item.mail.notice !== "failing" || failure === undefined || item.firedAt !== state.lastWarningAt
    || Date.parse(item.firedAt) < Date.parse(failure.since)) {return state;}
  return { ...state, checkFailure: { ...failure, told: false } };
};

// Only notices yield their slots. The saved reservation must also fit the old validator.
export const reserve = (def: Definition, state: State, mail: Mail): State => {
  const waiting = state.awaiting ?? [];
  if (waiting.length + deliveries(def, mail).length <= FIRE_SLOTS) {return state;}
  const kept = alarms(state);
  if (kept.length === waiting.length) {return state;}
  let next = state;
  for (const item of waiting) {next = noticeLost(next, item);}
  return { ...next, awaiting: kept };
};

export const endNotices = (state: State): State => ({
  ...state, ...(state.awaiting === undefined ? {} : { awaiting: alarms(state) }), pendingNotice: undefined,
});

export const remaining = (def: Definition, pending: Pending) => deliveries(def, pending.mail).filter((delivery) => !pending.delivered.includes(delivery.key));

// ---------- one tick ----------

/** A mail starts delivering: saved as pending before the first send. */
export const queue = (state: State, mail: Mail, now?: number): State => ({
  ...state, pending: { delivered: [], mail, ...(now === undefined ? {} : { firedAt: new Date(now).toISOString() }) },
});

/** Skip this route on restart. Save atomically with its outbox receipt, if any. */
export const delivered = (state: State, key: string): State =>
  state.pending === null ? state : { ...state, pending: { ...state.pending, delivered: [...state.pending.delivered, key] } };

// A terminal mail stays pending until every alarm outbox id settles.
// Repeats advance their fire cursor on handoff, independent of late delivery.
const draining = (def: Definition, state: State) => alarms(state).length > 0
  && (def.kind === "once" || state.pending?.mail.kind === "expired");

/** Apply the logical fire once, never again on a late receipt. */
export const settle = (def: Definition, state: State, now: number): State => {
  if (state.pending === null || remaining(def, state.pending).length > 0 || draining(def, state)) {return state;}
  const at = new Date(now).toISOString();
  if (state.pending.mail.kind === "expired") {return endNotices({ ...state, endedAt: at, lastSendError: state.deliveryLoss ?? null, pending: null, status: "expired" });}
  const { outputHash } = state.pending.mail;
  const next: State = {
    ...state, fires: state.fires + 1, lastFireAt: state.pending.firedAt ?? at, lastOutcome: "match",
    ...(outputHash === undefined ? {} : { lastOutputHash: outputHash }), lastSendError: state.deliveryLoss ?? null, pending: null,
  };
  return def.kind === "once" ? endNotices({ ...next, endedAt: at, status: "done" }) : next;
};

/** Pending handoffs go first. Only terminal watches wait for outbox delivery. */
export type Plan =
  | { readonly kind: "wait" }
  | { readonly kind: "stop" }
  | { readonly kind: "deliver" }
  | { readonly kind: "expire"; readonly mail: Mail }
  | { readonly kind: "check" };

export const plan = (def: Definition, state: State, now: number, host: string): Plan => {
  if (state.status !== "active") {return { kind: "stop" };}
  // A fire mail still pending at expiry is delivered first, then the expiry mail follows.
  if (state.pending !== null) {
    if (state.pendingNotice === undefined && draining(def, state) && remaining(def, state.pending).length === 0) {return { kind: "wait" };}
    return { kind: "deliver" };
  }
  if (def.expiresAt !== undefined && now >= Date.parse(def.expiresAt)) {return { kind: "expire", mail: expiryMail(def, state, host, new Date(now).toISOString()) };}
  return { kind: "check" };
};

// Keep the cause transient: installed runners share the same crash counter and state format.
const SSH_REFUSAL = /^\S+@[^\s@]+: Permission denied \([^\r\n()]+\)\.$/mu;
const HOST_KEY_FAILED = /^Host key verification failed\.$/mu;

const failureKind = ({ exitCode, timedOut, output }: CheckResult, def: Definition) => {
  if (timedOut || exitCode === null || exitCode === 126 || exitCode === 127 || (exitCode >= 129 && exitCode <= 192)) {return "crash";}
  const remoteFailure = exitCode === 255 && def.host !== undefined;
  if (remoteFailure && (HOST_KEY_FAILED.test(output) || SSH_REFUSAL.test(output))) {return "refused";}
  return remoteFailure ? "ssh" : undefined;
};

const failureAdvice = (refused: boolean, output: string) => {
  if (!refused) {return "Run the condition by hand. If it needs fixing, cancel this watch and arm it again with the fixed condition.";}
  if (HOST_KEY_FAILED.test(output)) {return "ssh doesn't know this machine's key, or it has changed. Find out why before accepting it.";}
  return "ssh refused the sign-in. Check the host name, leave host out for this machine, or have the key added.";
};

const failureNotice = (def: Definition, failure: CheckFailure, result: CheckResult, host: string, at: string, refused: boolean): Mail => ({
  body: [
    `${def.label}: the check has been failing instead of answering. It has failed ${failure.count} times in a row since ${failure.since}.`,
    ...(failure.kind === "ssh" ? ["The host hasn't answered over ssh for a day. That may be fine if this watch is waiting for that machine."] : []),
    checkEvidence(result, def),
    failureAdvice(refused, result.output),
    footer(def, host, at),
  ].join("\n\n"),
  kind: "expired", notice: "failing", summary: `Watch check failing: ${def.label}`.slice(0, 280),
});

// One unsent transition. Start cooldown only when a warning gets a slot.
export const noticeHandedOff = (state: State, at: string): State => {
  const clear = { ...state, pendingNotice: undefined };
  if (state.pendingNotice?.notice !== "failing" || state.checkFailure === undefined) {return clear;}
  return { ...clear, checkFailure: { ...state.checkFailure, told: true }, lastWarningAt: at };
};

const WARNING_INTERVAL_MS = 24 * 60 * 60_000;

const nextFailure = (previous: CheckFailure | undefined, kind: "crash" | "ssh", at: string): CheckFailure => {
  const prior = previous?.crashes ?? (previous?.kind === "crash" ? Math.min(previous.count, 3) : 0);
  const consecutive = kind === "crash" ? prior + 1 : 0;
  return {
    count: (previous?.count ?? 0) + 1,
    crashes: prior === 3 ? 3 : consecutive,
    kind: previous === undefined || previous.kind === kind ? kind : "mixed",
    since: previous?.since ?? at,
    told: previous?.told ?? false,
  };
};

const warningFailed = (state: State) => state.awaiting?.some((item) =>
  item.mail.notice === "failing" && item.id === null && item.firstDropped === true && !item.ambiguous);

const checkHealth = (def: Definition, state: State, result: CheckResult, host: string, at: string): State => {
  const previous = state.checkFailure;
  const kind = failureKind(result, def);
  if (kind === undefined) {
    if (previous === undefined) {return state;}
    const clear = { ...state, checkFailure: undefined };
    if (warningFailed(state) === true) {return endNotices(clear);}
    if (!previous.told) {return state.pendingNotice?.notice === "failing" ? { ...clear, pendingNotice: undefined } : clear;}
    return { ...clear, pendingNotice: {
      body: `${def.label}: the watch can see again. Its check has been answering since ${at}.`,
      kind: "expired", notice: "recovered", summary: `Watch check recovered: ${def.label}`.slice(0, 280),
    } };
  }
  const failure = nextFailure(previous, kind === "refused" ? "crash" : kind, at);
  const now = Date.parse(at);
  const due = failure.crashes === 3 || now - Date.parse(failure.since) >= WARNING_INTERVAL_MS;
  const cooling = state.lastWarningAt !== undefined && now - Date.parse(state.lastWarningAt) < WARNING_INTERVAL_MS;
  if (failure.told || !due || cooling) {return { ...state, checkFailure: failure };}
  return { ...state, checkFailure: failure, pendingNotice: failureNotice(def, failure, result, host, at, kind === "refused") };
};

/** After the check: should this tick mail, and with what? */
export const decide = (def: Definition, state: State, result: CheckResult | null, host: string, now: number): { readonly state: State; readonly mail: Mail | null } => {
  const at = new Date(now).toISOString();
  const matched = matches(def, result);
  const recorded: State = {
    ...state,
    lastCheck: result === null ? state.lastCheck : { at, exitCode: result.exitCode, matched, timedOut: result.timedOut },
    ticks: state.ticks + 1,
  };
  const checked = def.fire === "success" && result !== null ? checkHealth(def, recorded, result, host, at) : recorded;
  if (!matched) {return { mail: null, state: { ...checked, lastOutcome: "nomatch" } };}
  const outputHash = def.dedupeOn === "output" && result !== null ? createHash("sha256").update(result.output.trimEnd()).digest("hex") : undefined;
  if (dedupes(def) && checked.lastOutcome === "match" && (outputHash === undefined || outputHash === checked.lastOutputHash)) {
    return { mail: null, state: checked };
  }
  const mail = fireMail(def, result, host, at);
  return { mail: outputHash === undefined ? mail : { ...mail, outputHash }, state: checked };
};

// ---------- systemd units ----------

/** Seconds each `ratking send` may take, and the unit's start budget built from it. */
export const SEND_TIMEOUT_SECONDS = 60;
export const KILL_GRACE_SECONDS = 5;
/** Allow leftover, new and expiry mail, all lookups, one replacement and a check notice per tick. */
export const startBudgetSeconds = (def: Definition) => def.checkTimeoutSeconds + 15 + 3 * (def.to.length + def.cc.length + 1) * (SEND_TIMEOUT_SECONDS + KILL_GRACE_SECONDS) + 60
  + MAX_LOOKUPS * (LOOKUP_SECONDS + KILL_GRACE_SECONDS) + 2 * (SEND_TIMEOUT_SECONDS + KILL_GRACE_SECONDS);

export interface UnitPaths {
  readonly node: string;
  readonly cli: string;
  readonly envFile: string;
}

/** Unit-file arguments carry no quoting at all: anything outside this set is refused. */
// The first character can't be one of systemd's prefixes (- @ + : !), which change what a line means.
const SAFE_ARG = /^[A-Za-z0-9_./][A-Za-z0-9_./@+:-]*$/u;
export const safeArg = (value: string, what: string) => {
  if (!SAFE_ARG.test(value)) {refuse(`${what} "${value}" has characters a unit file would need quoting for`, "use a path made of letters, digits and . _ / @ + : -, not starting with - @ + or :");}
  return value;
};
/** Runs of anything that is not printable ASCII or above it: the C0 controls and DEL. */
const CONTROLS = /[^ -~\u0080-\u{10FFFF}]+/gu;
// Cut before escaping, so a %% is never split; drop a trailing backslash, which systemd reads as a line continuation.
const oneLine = (text: string) => text.replaceAll(CONTROLS, " ").slice(0, 200).replace(/\\+$/u, "").replaceAll("%", "%%");

export const unitName = (id: string) => `hostwatch-${id}`;

/** KEY=value lines for EnvironmentFile=. Values are refused rather than quoted. */
export const envFile = (env: Readonly<Record<string, string>>) =>
  `${Object.entries(env).map(([key, value]) => `${key}=${safeArg(value, key)}`).join("\n")}\n`;

/** One tick per start. The runner takes the watch's flock itself (see cli.ts), shared with cancel and refresh. */
export const serviceUnit = (def: Definition, paths: UnitPaths) => [
  "[Unit]",
  `Description=host-watch ${def.id}: ${oneLine(def.label)}`,
  "",
  "[Service]",
  "Type=oneshot",
  `EnvironmentFile=${safeArg(paths.envFile, "env file")}`,
  "UMask=0077",
  "Nice=10",
  `TimeoutStartSec=${startBudgetSeconds(def)}`,
  `ExecStart=${[paths.node, paths.cli, "run", def.id].map((arg) => safeArg(arg, "ExecStart argument")).join(" ")}`,
  "",
].join("\n");

/**
 * Every watch runs on a calendar timer, so it has exactly one trigger and a next-run time.
 * Persistent=true runs a missed tick once after a reboot. A "now" first check is a direct start at arm time.
 */
export const timerUnit = (def: Definition) => [
  "[Unit]",
  `Description=host-watch ${def.id} timer: ${oneLine(def.label)}`,
  "",
  "[Timer]",
  `OnCalendar=${calendarOf(def)}`,
  "Persistent=true",
  `AccuracySec=${Math.min(60, Math.max(1, Math.floor((def.intervalSeconds ?? 1200) / 20)))}s`,
  `Unit=${unitName(def.id)}.service`,
  "",
  "[Install]",
  "WantedBy=timers.target",
  "",
].join("\n");
