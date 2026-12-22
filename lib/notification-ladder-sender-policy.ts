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
  if (!ladderMilestoneIsCustomerMessage(dayPastDue)) return EMPTY_CHANNELS;
  return LADDER_TEXT_ONLY_DAYS.includes(dayPastDue) ? LADDER_TEXT_ONLY_CHANNELS : LADDER_CUSTOMER_CHANNELS;
}

/**
 * Rungs the written policy delivers by TEXT ONLY.
 *
 * Day 30 is the only one. The printed maintenance protocol lists days 10, 15,
 * 20 and 25 as "text and email" and day 30 as a text, with no email beside it.
 * Until 2026-12-22 every customer rung here was both channels, so day 30 sent
 * an email the protocol does not ask for - the one place the ladder spoke more
 * often than the policy allows. Days 10, 15, 20 and 25 are unchanged.
 *
 * This is a DELIVERY fact, not a copy fact: the day 30 wording is unchanged and
 * is still re-checked by its own validator before it goes.
 */
export const LADDER_TEXT_ONLY_DAYS: readonly number[] = Object.freeze([30]);
const LADDER_TEXT_ONLY_CHANNELS: readonly ("sms" | "email")[] = Object.freeze(["sms"]);

/** True when this rung delivers an email at all. */
export function ladderRungSendsEmail(dayPastDue: number): boolean {
  return ladderCustomerChannels(dayPastDue).includes("email");
}

const EMPTY_CHANNELS: readonly ("sms" | "email")[] = Object.freeze([]);

/**
 * WHO THE LADDER'S EMAILS COME FROM.
 *
 * Added 2026-11-28, when the ladder gained a send path. Until then only the
 * text had a pinned sender, because only the text was ever going to be sent.
 *
 * THE SENDING DOMAIN IS NOW VERIFIED (2026-12-22), and the email half is open.
 * `lc.flexxlandscaping.com` was added as a dedicated sending domain on the
 * Flexx Landscaping location and its six DNS records - SPF, DKIM, the tracking
 * CNAME, two Mailgun MX and a subdomain DMARC - were published at the registrar
 * and confirmed on both authoritative nameservers before GoHighLevel was asked
 * to check them. GoHighLevel reports all six verified, SSL issued, and the
 * domain "verified and ready to send".
 *
 * THE ADDRESS is `info@flexxlandscaping.com`, set as the domain's dedicated
 * header in the same pass. A subdomain does NOT force the From address onto
 * that subdomain: GoHighLevel's own setup page states that sending through a
 * subdomain still allows a root-domain From address, which is why the company
 * writes as itself while GoHighLevel's sending reputation stays walled off on
 * `lc.`. The mailbox was confirmed to exist and be active in the company's
 * Google Workspace - it was NOT assumed, and no test email was sent to find
 * out. The previous address, `preston@flexxlandscaping.com`, was the location
 * record's own and was the best available while no domain was verified.
 *
 * WHY THE FLAG BELOW IS STILL NOT AN ENVIRONMENT VARIABLE. The reasoning that
 * put it here has not changed just because it is now true. A variable would let
 * a deployment assert a fact about a domain that nobody looked at. A person
 * looked at this one, in the GoHighLevel UI, and that is what this commit
 * records. If the domain is ever removed or fails re-verification, this goes
 * back to false the same way: in a reviewed change, not a redeploy.
 *
 * WHAT THIS DOES NOT CLAIM. A verified domain is permission to send, not proof
 * of arrival. It does not mean mail will land in an inbox: GoHighLevel warns
 * that a new sending domain needs two to four weeks of warm-up before inbox
 * providers trust it, and this one has no sending history at all. The measured
 * failure that justified the hold - 16 emails on 2026-11-24, every one with no
 * usable outcome, against 15 texts delivered - was an unverified-domain
 * failure. Clearing it removes that cause; it does not promise delivery.
 */
export const LADDER_EMAIL_SENDER = Object.freeze({
  address: "info@flexxlandscaping.com",
  channel: "email",
  scope: "conversations/message.write",
  source: "ghl-dedicated-domain-header" as const,
  observedOn: "2026-12-22" as const,
  evidenceRef: "GHL Email Services > Dedicated Domain lc.flexxlandscaping.com: verified, dedicated header info@flexxlandscaping.com",
  approvalRef: "owner-approved-2026-12-22-ladder-email-sender-info-address",
  /**
   * TRUE since 2026-12-22, confirmed by a person in the GoHighLevel UI, which
   * reports the domain "verified and ready to send". While it is false the
   * email half of every rung holds; see `ladderEmailSendingHold()`.
   */
  sendingDomainVerified: true as const,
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
