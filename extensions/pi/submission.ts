import { Schema } from "effect";

import { Prompt, prompt } from "../../src/compile.ts";
import { PlanRefused } from "./host.ts";

// Carry the admission decision through RunHostPort's existing per-plan error channel.
// Unlike a declared PlanRefused (422), it needs a body-specific fix.
export class BodyRefused extends PlanRefused.extend<BodyRefused>("BodyRefused")({ refusal: Prompt }) {}

const BodyError = Schema.Literals(["FleetBodyTooLarge", "FleetCredentialScanLimit", "FleetSubmissionRefused", "SandboxTemplatesDeskOnly"]);
export const isBodyError = Schema.is(BodyError);
const decodeBodyError = Schema.decodeUnknownOption(Schema.Struct({ error: BodyError, message: Schema.optionalKey(Schema.Unknown) }));
const tooLarge = /^(?:Directory requests may carry at most \d+ bytes\. Send a smaller JSON body and retry\.|Requests may carry at most \d+ bytes\. This one is larger, so nothing was stored or run\. Send only the parts of each doc the steps need, or split the work into several runs, then retry\.)$/u;
const invalid = "This submission could not be checked for credentials. Send a valid JSON object and retry.";

const keyMarkers = "This submission could not be checked for credentials because it has private-key BEGIN or END markers near text that could be a key, or has too many markers to check. If it holds a key, pass the key's secret-store name instead. If it only mentions markers, write them without their dashes and retry.";

// worker-handler.ts: admitBody and credentialResponse. Classify by wire code, never by prose.
// Only render the worker's known messages: arbitrary response text could echo evidence.
export const bodyRefusal = (status: number, body: unknown) => {
  const decoded = decodeBodyError(body);
  if (decoded._tag === "None") {return null;}
  const { error, message } = decoded.value;
  const refuse = (why: string, fix: string, accepted = "a JSON submission small enough to check, with secret-store names instead of credentials") => new BodyRefused({ errors: [why], refusal: prompt({
    accepted,
    debug: `Mischief submitPlan (HTTP ${status})`, did: "called submitPlan", fix, tag: error, why,
  }) });
  if (status === 403 && error === "SandboxTemplatesDeskOnly") {
    return refuse("Only listed desks can submit plans with web and GitHub tools or a checkout",
      "ask your desk to run it, pass the evidence as docs, or use tools: [] without a checkout",
      "a model-only plan or a submission from a listed desk");
  }
  if (status === 413 && error === "FleetBodyTooLarge") {
    return refuse(typeof message === "string" && tooLarge.test(message) ? message : "the submission exceeds the request size limit", "send only the parts of each doc the steps need, or split the work into several runs, then retry");
  }
  if (status === 403 && error === "FleetCredentialScanLimit") {
    if (message === keyMarkers) {
      return refuse(keyMarkers,
        "if the submission holds a key, pass its secret-store name instead; if it only mentions markers, write them without their dashes and retry",
        "a JSON submission with secret-store names instead of keys and private-key markers written without dashes");
    }
    return refuse("This submission could not be checked for credentials. Send a smaller JSON object and retry.", "split the evidence into smaller requests and retry");
  }
  if (status === 403 && error === "FleetSubmissionRefused") {
    return message === invalid ? refuse(invalid, "send a valid JSON object and retry") : refuse("this brief carries a credential; pass its secret-store name instead", "replace the credential with its secret-store name and retry");
  }
  return null;
};
