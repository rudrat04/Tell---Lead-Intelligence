import { createHash } from "node:crypto";
import type { Pack, CapName } from "@tell/config";
import { postSystemPrompt } from "./post.js";
import { verifierPrompt } from "./verifier.js";
import { analystSystemPrompt } from "./analyst.js";
import { playBuilderSystem } from "./play-builder.js";
import { judgeSystem } from "./judge.js";
import { researchPrompt } from "./buyers.js";
import { oppDraftSystemPrompt } from "./opportunity-draft.js";
import { fitSystemPrompt } from "./fit-check.js";
import { eventSystemPrompt } from "./event-check.js";
import { ownersSystemPrompt } from "./signal-owners.js";
import { explainSystemPrompt } from "./lead-explain.js";
import { precedentSystemPrompt } from "./precedent.js";
import { awardSystemPrompt, biddersSystemPrompt } from "./award-check.js";
import { tenderMailSystemPrompt } from "./tender-mail.js";
import { alertMailSystemPrompt } from "./alert-mail.js";
import { scannedConsentSystem } from "./scanned-consents.js";

/**
 * Every LLM step in one list (PLAN-structure.md Phase 4): what it does, the model, the daily dollar cap it spends
 * under (config/src/caps.ts) and its prompt. `stepVersion` is a short hash of the system prompt for a pack, so a prompt
 * change is a visible, deliberate event: evals/steps.test.ts snapshots every step's version (against the fixture pack)
 * and fails until the new one is accepted with `vitest -u`, which puts the change in the commit. `pnpm sources` prints
 * the live pack's versions. (The event check also stores EVENT_CHECK_VERSION on every row: bump it to re-check.)
 */
export interface LlmStep {
  id: string;
  does: string;
  model: "haiku" | "sonnet";
  cap: CapName;
  /** the leads it serves: opportunity leads, the legacy digest, or both */
  serves: "opportunities" | "legacy" | "shared";
  prompt: (pack: Pack) => string;
}

export const LLM_STEPS: LlmStep[] = [
  { id: "event_check", does: "fact-checks an event against its own text: what happened, stage, needs, the notice", model: "haiku", cap: "EVENT_DAILY_CAP_USD", serves: "opportunities", prompt: () => eventSystemPrompt() },
  { id: "fit_check", does: "proof of fit from the beneficiary's own site", model: "haiku", cap: "FIT_DAILY_CAP_USD", serves: "opportunities", prompt: () => fitSystemPrompt() },
  { id: "lead_explain", does: "why them, the play and the next step for one lead", model: "haiku", cap: "EXPLAIN_DAILY_CAP_USD", serves: "opportunities", prompt: () => explainSystemPrompt() },
  { id: "signal_owners", does: "who owns the purchase at the signal's company (department, titles, place)", model: "haiku", cap: "OWNERS_DAILY_CAP_USD", serves: "opportunities", prompt: () => ownersSystemPrompt() },
  { id: "precedents", does: "who won similar tenders, from news results", model: "haiku", cap: "PRECEDENT_DAILY_CAP_USD", serves: "opportunities", prompt: () => precedentSystemPrompt() },
  { id: "award_check", does: "has a watched tender been awarded, and to whom", model: "haiku", cap: "AWARD_DAILY_CAP_USD", serves: "opportunities", prompt: () => awardSystemPrompt() },
  { id: "bidders", does: "who bid for a watched tender", model: "haiku", cap: "AWARD_DAILY_CAP_USD", serves: "opportunities", prompt: () => biddersSystemPrompt() },
  { id: "tender_mail", does: "tenders listed in a tender alert email", model: "haiku", cap: "TENDER_MAIL_DAILY_CAP_USD", serves: "opportunities", prompt: () => tenderMailSystemPrompt() },
  { id: "alert_mail", does: "items listed in an alert email", model: "haiku", cap: "ALERT_MAIL_DAILY_CAP_USD", serves: "opportunities", prompt: () => alertMailSystemPrompt() },
  { id: "scanned_consents", does: "approved applications in scanned pollution-board minutes", model: "haiku", cap: "KSPCB_DAILY_CAP_USD", serves: "opportunities", prompt: () => scannedConsentSystem() },
  { id: "opp_draft", does: "the on-click email draft for an opportunity lead (Sonnet, Haiku when its cap is spent)", model: "sonnet", cap: "WRITER_DAILY_CAP_USD", serves: "opportunities", prompt: (p) => oppDraftSystemPrompt(p) },
  { id: "post_extract", does: "Gate 3: what a post asks for", model: "haiku", cap: "HAIKU_DAILY_CAP_USD", serves: "legacy", prompt: (p) => postSystemPrompt(p.extractor) },
  { id: "post_verify", does: "Gate 4: is the need genuine", model: "haiku", cap: "HAIKU_DAILY_CAP_USD", serves: "legacy", prompt: (p) => verifierPrompt(p.extractor.need_description) },
  { id: "analyst", does: "the opener, email draft and LinkedIn message for a digest lead", model: "sonnet", cap: "WRITER_DAILY_CAP_USD", serves: "legacy", prompt: (p) => analystSystemPrompt(p) },
  { id: "play_builder", does: "a play built from an account's evidence", model: "haiku", cap: "HAIKU_DAILY_CAP_USD", serves: "legacy", prompt: (p) => playBuilderSystem(p) },
  { id: "judge", does: "judged scoring: specific, urgent, prize, deliverable", model: "haiku", cap: "JUDGE_DAILY_CAP_USD", serves: "legacy", prompt: (p) => judgeSystem(p) },
  { id: "research", does: "what a lead sells, who pays it, which intelligence module fits", model: "haiku", cap: "RESEARCH_DAILY_CAP_USD", serves: "legacy", prompt: (p) => researchPrompt(p, null) },
];

/** A step's version for a pack: the first 8 hex of sha256 over its system prompt. */
export const stepVersion = (step: LlmStep, pack: Pack): string => createHash("sha256").update(step.prompt(pack)).digest("hex").slice(0, 8);
