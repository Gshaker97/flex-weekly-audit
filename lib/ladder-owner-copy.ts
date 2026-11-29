/**
 * THE OWNER'S OWN LADDER WORDING, approved 2026-11-29, pinned verbatim.
 *
 * These are the company's texts, given word for word. Every one of them ends
 * with the office line, as instructed. The email on each rung sends this same
 * string, so the two halves of a pair cannot say different things.
 *
 * WHY SOME OF THEM ARE NOT ALWAYS WHAT GOES OUT
 *   Four of these five texts state a fact about the customer's account:
 *
 *     day 15      "A late fee of 3% has been applied"
 *     day 20, 25  "will continue to incur late fees every 15 days"
 *     day 30      "Your maintenance services have been temporarily suspended"
 *
 *   Measured against live Jobber on 2026-11-29: of 94 invoices that crossed
 *   day 15 since 2026-11-18, ZERO gained a late-fee line. Exactly two invoices
 *   in the whole checked set carry one at all - #6872 ($2.97 on $99) and #6884
 *   ($4.11 on $137), both correct at 3%, both applied by hand, both the same two
 *   found eleven days earlier. Not one currently open past-due invoice has a fee
 *   on it. Nothing records a suspension anywhere in the system.
 *
 *   So for today's customers those sentences are false. This module therefore
 *   pins each one as the ASSERTED body and pairs it with the wording the owner
 *   already approved on 2026-11-18 and 2026-11-24, which warns instead of
 *   asserting. `chooseLadderBody` picks by evidence, never by preference: the
 *   moment Jobber carries the fee, or a suspension is recorded, the owner's
 *   asserted words are what send, with no code change.
 *
 *   This is not a softening of the instruction. It is the instruction plus the
 *   standing rule that a fee is never claimed unless Jobber proves it, and the
 *   reason each rung held is reported by name rather than as a generic refusal.
 *
 * Day 10 asserts nothing - it mentions late fees only as something to avoid -
 * so the owner's text is what sends, always.
 *
 * Nothing here sends, renders a balance, reads a provider or names an amount.
 * It is words and the rules about words.
 */
import {
  DAY30_SMS_BODY_SUSPENDED, DAY30_SMS_BODY_UNVERIFIED, LADDER_OFFICE_PHONE,
  LADDER_SMS_BODIES, bodyAssertsASuspension, bodyAssertsLateFeesApplied,
  day30CopyIsValid, ladderWarningCopyIsValid,
} from "./notification-ladder-copy";
import {
  PROPOSED_DAY15_SMS_FEE_WARNING_BODY, day15SmsCopyWarnsWithoutClaiming,
  feeEvidenceProvesThreePercent, type Day15FeeEvidence,
} from "./notification-day15-pilot";
import { suspensionIsProven, type SuspensionEvidence } from "./notification-ladder-copy";

/** The date the account owner gave these exact words. */
export const OWNER_COPY_APPROVED_ON = "2026-11-29" as const;

/** Every rung ends with this, verbatim, on the owner's instruction. */
export const LADDER_OFFICE_LINE =
  `If you have any questions or concerns please reach out to our office at ${LADDER_OFFICE_PHONE}.` as const;

/**
 * Day 10. Claims nothing: fees appear only as something to avoid.
 *
 * Declared in `notification-copy-policy.ts` beside the digest that permits it
 * to name no amount, and re-exported here so every rung's words are readable
 * in one place.
 */
export { OWNER_DAY10_SMS_BODY as OWNER_DAY10_BODY } from "./notification-copy-policy";
import { OWNER_DAY10_SMS_BODY } from "./notification-copy-policy";

/** Day 15, ASSERTED. Needs Jobber's proof of a 3% fee on THIS invoice. */
export const OWNER_DAY15_ASSERTED_BODY =
  "This is your reminder that your invoice is past due. A late fee of 3% has been applied and we "
  + `kindly ask this invoice be paid before incurring any additional late fees. ${LADDER_OFFICE_LINE}`;

/** Day 20, ASSERTED. "will continue to incur" says fees already started. */
export const OWNER_DAY20_ASSERTED_BODY =
  "This is a reminder that your invoice is 20 days past due. This invoice will continue to incur "
  + "late fees every 15 days and may result in the temporary suspension of services until payment "
  + `is received. ${LADDER_OFFICE_LINE}`;

/** Day 25, ASSERTED. The day 20 text with the number changed, as instructed. */
export const OWNER_DAY25_ASSERTED_BODY =
  "This is a reminder that your invoice is 25 days past due. This invoice will continue to incur "
  + "late fees every 15 days and may result in the temporary suspension of services until payment "
  + `is received. ${LADDER_OFFICE_LINE}`;

/**
 * Day 30, ASSERTED. Needs proof this customer's services really are suspended.
 *
 * "maintenance" is the owner's word and is kept: irrigation has no day 30 rung,
 * so every customer who reaches this text is on maintenance.
 */
export const OWNER_DAY30_ASSERTED_BODY =
  "This is your final reminder that your invoice is 30 days past due. Your maintenance services "
  + "have been temporarily suspended until payment is received. If payment is not received after "
  + "35 days of the invoice due date, the invoice will be sent to collections. "
  + LADDER_OFFICE_LINE;

/** The owner's wording for each rung, whether or not it is sendable today. */
export const OWNER_LADDER_BODIES: Readonly<Record<10 | 15 | 20 | 25 | 30, string>> = Object.freeze({
  10: OWNER_DAY10_SMS_BODY,
  15: OWNER_DAY15_ASSERTED_BODY,
  20: OWNER_DAY20_ASSERTED_BODY,
  25: OWNER_DAY25_ASSERTED_BODY,
  30: OWNER_DAY30_ASSERTED_BODY,
});

/** Why an asserted body could not be used. Reported, never swallowed. */
export type AssertedCopyHold =
  | "no_late_fee_on_this_invoice_in_jobber"
  | "no_suspension_on_record_for_this_customer";

export type LadderBodyChoice = Readonly<{
  body: string;
  /** True when the owner's asserted wording is what will be sent. */
  asserted: boolean;
  /** Set only when the asserted wording was held back. */
  heldReason: AssertedCopyHold | null;
  /** The body passed the validator for the rung it belongs to. */
  valid: boolean;
}>;

const choice = (
  body: string, asserted: boolean, heldReason: AssertedCopyHold | null, valid: boolean,
): LadderBodyChoice => Object.freeze({ body, asserted, heldReason, valid });

export type LadderCopyFacts = Readonly<{
  invoiceId: string;
  jobberClientId: string;
  /** Jobber's own arithmetic proof of a 3% fee on this invoice, or null. */
  feeEvidence: Day15FeeEvidence | null;
  /** Proof this customer's services are suspended, or null. */
  suspensionEvidence: SuspensionEvidence | null;
}>;

/**
 * The body this rung may actually send, and whether it is the owner's asserted
 * wording or the approved warning.
 *
 * Decided ONLY by evidence. There is deliberately no flag, environment variable
 * or caller boolean that can promote an asserted body without proof: a variable
 * would let a deployment assert a fee nobody charged.
 */
export function chooseLadderBody(
  dayPastDue: number, facts: LadderCopyFacts,
): LadderBodyChoice | null {
  if (!facts || typeof facts !== "object") return null;
  switch (dayPastDue) {
    case 10:
      // Nothing to prove, so the owner's words are simply the words.
      return choice(OWNER_DAY10_SMS_BODY, true, null, ladderWarningCopyIsValid(OWNER_DAY10_SMS_BODY));
    case 15: {
      if (feeEvidenceProvesThreePercent(facts.feeEvidence, facts.invoiceId)) {
        return choice(OWNER_DAY15_ASSERTED_BODY, true, null,
          bodyAssertsLateFeesApplied(OWNER_DAY15_ASSERTED_BODY));
      }
      const body = PROPOSED_DAY15_SMS_FEE_WARNING_BODY;
      return choice(body, false, "no_late_fee_on_this_invoice_in_jobber",
        day15SmsCopyWarnsWithoutClaiming(body));
    }
    case 20:
    case 25: {
      const asserted = dayPastDue === 20 ? OWNER_DAY20_ASSERTED_BODY : OWNER_DAY25_ASSERTED_BODY;
      if (feeEvidenceProvesThreePercent(facts.feeEvidence, facts.invoiceId)) {
        return choice(asserted, true, null, bodyAssertsLateFeesApplied(asserted));
      }
      const body = LADDER_SMS_BODIES[dayPastDue as 20 | 25];
      return choice(body, false, "no_late_fee_on_this_invoice_in_jobber",
        ladderWarningCopyIsValid(body));
    }
    case 30: {
      const proven = suspensionIsProven(facts.suspensionEvidence, facts.jobberClientId);
      if (proven) {
        // The owner's text and the pinned asserted text must stay the same
        // sentence about suspension; the validator is what proves it.
        return choice(OWNER_DAY30_ASSERTED_BODY, true, null,
          day30CopyIsValid(OWNER_DAY30_ASSERTED_BODY, true)
            && bodyAssertsASuspension(OWNER_DAY30_ASSERTED_BODY));
      }
      const body = DAY30_SMS_BODY_UNVERIFIED;
      return choice(body, false, "no_suspension_on_record_for_this_customer",
        day30CopyIsValid(body, false));
    }
    default:
      return null;
  }
}

/**
 * The owner's asserted day 30 wording and the pre-existing asserted body say
 * the same thing; this records that rather than leaving two near-copies to
 * drift. Exported so a test can hold them together.
 */
export const DAY30_ASSERTED_BODIES: readonly string[] =
  Object.freeze([OWNER_DAY30_ASSERTED_BODY, DAY30_SMS_BODY_SUSPENDED]);
