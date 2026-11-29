/**
 * WHO THE LADDER SENDS AS, AND WHAT EACH RUNG DELIVERS.
 *
 * Both of these are the account owner's decisions, recorded here on 2026-11-19
 * rather than left implicit in a runner. Code elsewhere may read this policy; no
 * code anywhere may invent it.
 *
 * THE SENDING NUMBER. Approved by the owner on 2026-11-19 as the number every
 * ladder text sends from. It is the only SMS-capable number on the location
 * (observed through GoHighLevel's own phone-number list on 2026-11-18) and it
 * is the number the one approved staff test text actually went out from and
 * came back `delivered` on, so it is proven and not merely configured.
 *
 * It is pinned here rather than read from an environment variable on purpose: a
 * mistyped variable would send from a number customers do not recognise, or
 * fail at the provider, and neither failure would be visible until a customer
 * replied to nobody. The office number already lives in the pinned copy for the
 * same reason. Neither is a secret - both are numbers customers see.
 *
 * WHAT EACH RUNG DELIVERS. Days 10, 15, 20, 25 and 30 are messages to the
 * customer: ONE TEXT AND ONE EMAIL, carrying the same words. Days 21 and 35 are
 * internal: day 21 is Angie's call, day 35 is her collections decision.
 *
 * ONE TEXT AND ONE EMAIL, decided by the owner on 2026-11-24. Until then a
 * homeowner rung was a text only. The two are one message delivered twice, not
 * two messages: the email body is the text body, the identical string, so the
 * words cannot drift apart. See `notification-ladder-email.ts`.
 *
 * ONE PAIR PER CUSTOMER PER DAY, not one pair per invoice. A customer with
 * three overdue invoices gets one text and one email. That cap is enforced
 * where sends are reserved, not here.
 *
 * DAY 21 IS A TASK ONLY. Decided by the owner on 2026-11-19. The legacy Fixed
 * Automation workflow sends an email AND an internal text on day 21, and the
 * evaluator still describes it that way, marked "observed, not approved". It is
 * now approved in the other direction: day 21 delivers one task for Angie and
 * no message at all. One call should be raised once.
 */
import type { GhlSenderReview } from "./notification-ghl-contract";
import { LADDER_CUSTOMER_CHANNELS } from "./notification-ladder-email";
import { CATCHUP_SMS_SUFFIX } from "./catchup-copy";

export const LADDER_SMS_SENDER = Object.freeze({
  /** E.164. The only SMS-capable number on this location, and the proven one. */
  number: "+16028548131",
  channel: "sms",
  scope: "conversations/message.write",
  /** The owner's approval, for the audit trail. */
  approvalRef: "owner-approved-2026-11-19-ladder-sms-sender",
  /** The one send that proved this number really delivers. */
  provenBy: "staff-test-sms-2026-11-18-delivered",
} as const);

/**
 * What a rung delivers. A rung the ladder does not have returns null.
 *
 * `customer_message` is one text AND one email with the same body. The old name
 * for it was "customer_sms", which stopped being true on 2026-11-24.
 */
export type LadderDelivery = "customer_message" | "internal_task";

const DELIVERY: Readonly<Record<number, LadderDelivery>> = Object.freeze({
  10: "customer_message", 15: "customer_message", 20: "customer_message",
  21: "internal_task",
  25: "customer_message", 30: "customer_message",
  35: "internal_task",
});

export function ladderDelivery(dayPastDue: number): LadderDelivery | null {
  return Number.isSafeInteger(dayPastDue) && Object.hasOwn(DELIVERY, dayPastDue)
    ? DELIVERY[dayPastDue] : null;
}

/** Days that message the customer - one text and one email - in ladder order. */
export const LADDER_CUSTOMER_MESSAGE_DAYS: readonly number[] = Object.freeze(
  Object.keys(DELIVERY).map(Number).filter(day => DELIVERY[day] === "customer_message").sort((a, b) => a - b));

/**
 * The old name, kept so no caller silently reads an undefined list. It is the
 * same days; each of them now delivers an email beside the text.
 */
export const LADDER_CUSTOMER_SMS_DAYS: readonly number[] = LADDER_CUSTOMER_MESSAGE_DAYS;

/** Days that raise internal work instead of messaging anyone. */
export const LADDER_INTERNAL_TASK_DAYS: readonly number[] = Object.freeze(
  Object.keys(DELIVERY).map(Number).filter(day => DELIVERY[day] === "internal_task").sort((a, b) => a - b));

/**
 * The sender review for a ladder text.
 *
 * The contract will only build a request when this matches the binding exactly,
 * so this is the single place the approval is expressed. It carries no
 * credential: approval to send as a number is not the ability to send.
 */
export function ladderSenderReview(accountId: string, locationId: string): GhlSenderReview {
  return Object.freeze({
    accountId, locationId, channel: "sms" as const, sender: LADDER_SMS_SENDER.number,
    scope: LADDER_SMS_SENDER.scope, approved: true as const, validated: true as const,
    evidenceRef: LADDER_SMS_SENDER.approvalRef,
  });
}

/**
 * Is this milestone a customer message at all?
 *
 * The evaluator holds a milestone whose channel policy is empty, which is the
 * right answer for a message and the WRONG answer for a task - a day 21 task is
 * not an undeclared message. Callers use this to tell the two apart instead of
 * reading an empty channel list as a fault.
 */
export function ladderMilestoneIsCustomerMessage(dayPastDue: number): boolean {
  return ladderDelivery(dayPastDue) === "customer_message";
}

/**
 * The channels a rung delivers on. A homeowner rung is both, always; an
 * internal rung messages nobody, so it is empty.
 *
 * This is the single place the "text AND email" decision is read from, so a
 * caller cannot deliver one half of a pair by accident.
 */
export function ladderCustomerChannels(dayPastDue: number): readonly ("sms" | "email")[] {
  return ladderMilestoneIsCustomerMessage(dayPastDue) ? LADDER_CUSTOMER_CHANNELS : EMPTY_CHANNELS;
}

const EMPTY_CHANNELS: readonly ("sms" | "email")[] = Object.freeze([]);

/**
 * WHO THE LADDER'S EMAILS COME FROM, and the one thing nobody can prove yet.
 *
 * Added 2026-11-28, when the ladder gained a send path. Until then only the
 * text had a pinned sender, because only the text was ever going to be sent.
 *
 * THE ADDRESS is the location's own, read from GoHighLevel read-only on
 * 2026-11-24: the Flexx Landscaping location record carries
 * `preston@flexxlandscaping.com` as both `location.email` and
 * `location.business.email`, and it is the only address GoHighLevel exposes for
 * the location itself. Staff logins are not the location's sending identity, so
 * none of them is pinned. It is reused from `catchup-sender-policy.ts` rather
 * than restated, so the catch-up and the ladder cannot drift apart about who
 * the company is.
 *
 * THE SENDING DOMAIN IS NOT VERIFIED, and that is why the email half holds.
 * GoHighLevel exposes no endpoint that reports a verified sending identity or a
 * dedicated domain - all three documented paths 404 - so nothing in code can
 * establish it. What IS established is what happens without it: on 2026-11-24
 * the catch-up sent 16 emails through this account and every one of them came
 * back with no usable outcome, against 15 texts that were delivered. So an
 * unverified domain here is not a theoretical deliverability worry, it is a
 * measured total failure.
 *
 * The owner's decision (2026-11-28) is therefore that the email half HOLDS
 * CLEANLY with a reason rather than being attempted and failing. The text still
 * goes. That is a deliberate exception to "one text and one email, or neither":
 * attempting an email that cannot arrive buys nothing and burns a ledger row
 * that can never be released, which would stop the email ever being sent once
 * the domain IS verified.
 *
 * TO TURN THE EMAIL HALF ON, a person verifies the sending domain in the
 * GoHighLevel UI and then flips `sendingDomainVerified` to true in this file,
 * in a reviewed change. It is NOT an environment variable on purpose: a
 * variable would let a deployment assert a fact about a domain that nobody
 * looked at.
 */
export const LADDER_EMAIL_SENDER = Object.freeze({
  address: "preston@flexxlandscaping.com",
  channel: "email",
  scope: "conversations/message.write",
  source: "ghl-location-record" as const,
  observedOn: "2026-11-24" as const,
  evidenceRef: "GET /locations/<id>: location.email and location.business.email",
  approvalRef: "owner-approved-2026-11-28-ladder-email-sender",
  /**
   * FALSE until a person confirms it in the GoHighLevel UI. While it is false
   * the email half of every rung holds; see `ladderEmailSendingHold()`.
   */
  sendingDomainVerified: false as const,
} as const);

/** The hold reason the email half carries while the domain is unverified. */
export const LADDER_EMAIL_DOMAIN_HOLD_REASON = "email_sending_domain_not_verified" as const;

/**
 * Why the email half cannot be sent, or null when it can.
 *
 * A function rather than a bare boolean so every caller reports the same
 * sentence and no caller has to remember what the flag means.
 */
export function ladderEmailSendingHold(): string | null {
  return LADDER_EMAIL_SENDER.sendingDomainVerified ? null : LADDER_EMAIL_DOMAIN_HOLD_REASON;
}

/** The sender review for a ladder email. Carries no credential, like the SMS one. */
export function ladderEmailSenderReview(accountId: string, locationId: string): GhlSenderReview {
  return Object.freeze({
    accountId, locationId, channel: "email" as const, sender: LADDER_EMAIL_SENDER.address,
    scope: LADDER_EMAIL_SENDER.scope, approved: true as const, validated: true as const,
    evidenceRef: LADDER_EMAIL_SENDER.approvalRef,
  });
}

/**
 * The opt-out line the provider appends to every ladder text.
 *
 * The pinned ladder bodies do not carry it, and must not: the contract's own
 * suffix policy is the sanctioned way to record that the app adds it, and the
 * wire body stays exactly the validated string. The suffix itself is reused
 * from the catch-up so one account never sends two different opt-out lines.
 */
export function ladderSmsReceiptSuffixPolicy(accountId: string, locationId: string) {
  return Object.freeze({
    mode: "reviewed-exact-native-sms-suffix" as const,
    version: "2021-07-28" as const,
    channel: "sms" as const,
    source: "app" as const,
    accountId, locationId,
    sender: LADDER_SMS_SENDER.number,
    suffix: CATCHUP_SMS_SUFFIX,
    evidenceRef: LADDER_SMS_SENDER.approvalRef,
  });
}
