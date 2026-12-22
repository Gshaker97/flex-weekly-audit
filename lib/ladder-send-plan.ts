/**
 * WHAT THE LADDER WOULD ACTUALLY SEND, for one rung of one invoice.
 *
 * Pure. It takes a decision the ladder planner has already made - `planLadderDay`
 * returned `send_message`, with words that passed their own validator - and
 * answers the questions the planner deliberately does not: who exactly, at
 * which address, on which channels, or why not.
 *
 * IT CAN ONLY EVER NARROW. Given a `send_message` it may return a hold; it can
 * never turn a hold into a send, write or edit a body, or choose a different
 * rung. Everything it adds is a check.
 *
 * THE FIVE RULES THE OWNER STATED (2026-11-28), AND WHERE EACH ONE LIVES:
 *
 *   1. One text and one email, the same words, at the same time.
 *      The words are structurally identical already - `ladderEmail()` returns
 *      the text's own string - and this module re-asserts it rather than
 *      trusting it. Both channels are planned together or not at all, EXCEPT
 *      for the one documented exception in rule 5.
 *
 *   2. At most one text and one email per customer per day, nobody twice.
 *      Not here. The run-level cap is `lib/ladder-send-runner.ts`, and the
 *      durable one is the notification ledger's own unique indexes. A pure
 *      function cannot promise "once", so it does not pretend to.
 *
 *   3. Only invoices issued on or after 2026-01-01.
 *      Checked HERE, against the invoice's own issue date, even though the
 *      candidate query already filters on it. Two independent checks, because
 *      the query decides which rows are looked at and this decides what may be
 *      sent, and a widened query must not quietly widen who gets messaged.
 *
 *   4. Never guess a recipient.
 *      `lib/ladder-send-holds.ts` owns that, and its decision arrives here
 *      already made. This module refuses to proceed without one.
 *
 *   5. Use the address GoHighLevel itself offers, and hold the email cleanly
 *      while the sending domain is unverified.
 *      The destination for each channel must be the address read off the live
 *      GoHighLevel contact - not the Jobber copy of it - because the send
 *      contract requires the destination to be an exact association of that
 *      contact and will refuse anything else. And while
 *      `LADDER_EMAIL_SENDER.sendingDomainVerified` is false the email half is
 *      returned as a HOLD with its reason while the text still goes.
 *
 * WHY THE EMAIL HOLD IS NOT TREATED AS A BROKEN PAIR. "Both halves or neither"
 * exists so a customer is never told two different things. An email that is
 * never attempted tells them nothing, and attempting one that cannot arrive
 * would burn a ledger row with no release - which would stop the email going
 * out on the day the domain IS verified. So the pair is completed later rather
 * than destroyed now. The hold is reported on every run so it cannot be
 * forgotten.
 */
import { COLLECTIONS_SINCE } from "./lateInvoices";
import { invoiceCalendarDate } from "./invoice-reminder-clock";
import { eventKey } from "./notification-gate";
import { ladderEmailMatchesText } from "./notification-ladder-email";
import { ladderCustomerChannels, ladderEmailSendingHold } from "./notification-ladder-sender-policy";
import type { LadderHoldDecision } from "./ladder-send-holds";
import type { CatchupAction, CatchupChannel, CatchupSend } from "./catchup-plan";

/**
 * THE SEND SHAPES ARE THE CATCH-UP'S SHAPES, ON PURPOSE.
 *
 * `lib/catchup-dispatch.ts` holds the one send ORDER this repository has - the
 * live re-read, the reservation, pending, one attempt, the recorded outcome -
 * and it is the order that has actually sent messages to real customers. A
 * second copy of it for the ladder would be a second thing to keep right, and
 * the first time the two disagreed a customer would get something nobody
 * approved. So the ladder plans into the shapes that dispatcher already takes,
 * and reuses it rather than reimplementing it.
 *
 * The shapes carry nothing catch-up-specific: a recipient, a destination, a
 * channel, and the invoices the words mention.
 */
export type LadderSendAction = Extract<CatchupAction, { state: "send" }>;
export type LadderSend = CatchupSend;

/** The live facts about one customer, read per run. */
export type LadderRecipientFacts = Readonly<{
  accountId: string;
  jobberClientId: string;
  clientName: string | null;
  /** The single GoHighLevel contact, as the hold decision confirmed. */
  contactId: string | null;
  /**
   * The phone GoHighLevel holds for that contact, exactly as GoHighLevel gives
   * it. Not the Jobber copy: the send contract refuses a destination that is
   * not an exact association of the contact.
   */
  ghlPhone: string | null;
  /** The email GoHighLevel holds for that contact. Same rule. */
  ghlEmail: string | null;
  /** True only for an EXPLICIT opt-out. A blank setting is permission. */
  smsOptedOut: boolean;
  emailOptedOut: boolean;
}>;

/** The one invoice this rung is about. */
export type LadderSendInvoice = Readonly<{
  invoiceId: string;
  invoiceNumber: string;
  /** Integer cents, so no float can round inside a message. */
  balanceMinor: number;
  /** Phoenix calendar dates. */
  issuedOn: string | null;
  dueOn: string | null;
  dayPastDue: number;
}>;

/** What the ladder planner already decided for this rung. */
export type LadderPlannedMessage = Readonly<{
  contactId: string;
  body: string;
  /** Null on a text-only rung. Day 30 is the only one. */
  email: Readonly<{ subject: string; body: string }> | null;
  channels: readonly ("sms" | "email")[];
}>;

export type LadderSendDecision = Readonly<{
  state: "send" | "hold";
  /** Present only when state is "send". Ready for the dispatcher as-is. */
  action: LadderSendAction | null;
  /** The channels that will actually be attempted. */
  sends: readonly LadderSend[];
  /** Why a channel is not being attempted, or why nothing is. */
  reasons: readonly string[];
  /** Channels held with their own reason while the rest of the pair proceeds. */
  heldChannels: readonly Readonly<{ channel: CatchupChannel; reason: string }>[];
}>;

const sorted = (values: readonly string[]) => Object.freeze([...new Set(values)].sort());
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

/**
 * The cutoff, as a plain calendar date: "issued on or after 2026-01-01".
 *
 * WRITTEN OUT RATHER THAN DERIVED FROM `COLLECTIONS_SINCE`, which is a UTC
 * instant. Converting that instant to a Phoenix calendar date gives
 * 2025-12-31, because Phoenix is seven hours behind UTC - so deriving it would
 * silently widen the rule by one day. The two are kept in step by a test that
 * asserts this string is `COLLECTIONS_SINCE`'s own UTC date instead.
 */
export const LADDER_ISSUE_CUTOFF = "2026-01-01" as const;

/** `COLLECTIONS_SINCE`'s UTC date, so the test above has something to compare. */
export const LADDER_ISSUE_CUTOFF_SOURCE_UTC_DATE: string =
  COLLECTIONS_SINCE.toISOString().slice(0, 10);

/**
 * Was this invoice issued on or after the cutoff?
 *
 * An unreadable or absent issue date is NOT inside the cutoff. The rule is
 * "issued on or after 2026-01-01", and an invoice whose issue date cannot be
 * read has not been shown to satisfy it.
 */
export function ladderInvoiceIsInsideCutoff(issuedOn: string | null | undefined): boolean {
  const day = typeof issuedOn === "string" ? invoiceCalendarDate(issuedOn) : null;
  return day !== null && day >= LADDER_ISSUE_CUTOFF;
}

/**
 * Plans the two halves of one rung, or holds.
 *
 * `identity` is `ladderIdentityHold()`'s answer and is required: this function
 * will not decide for itself that a recipient is unambiguous.
 */
export function planLadderSend(input: Readonly<{
  planned: LadderPlannedMessage;
  recipient: LadderRecipientFacts;
  invoice: LadderSendInvoice;
  identity: LadderHoldDecision;
  /** Phoenix calendar date of this run. */
  sendOn: string;
}>): LadderSendDecision {
  const reasons: string[] = [];
  const heldChannels: { channel: CatchupChannel; reason: string }[] = [];
  const hold = (...extra: string[]): LadderSendDecision => Object.freeze({
    state: "hold", action: null, sends: Object.freeze([] as LadderSend[]),
    reasons: sorted([...reasons, ...extra]),
    heldChannels: Object.freeze(heldChannels.map(row => Object.freeze({ ...row }))),
  });

  const { planned, recipient, invoice, identity, sendOn } = input ?? ({} as never);
  if (!planned || !recipient || !invoice) return hold("send_plan_input_malformed");
  if (!identity || typeof identity.allowed !== "boolean") return hold("identity_decision_required");
  if (invoiceCalendarDate(sendOn) !== sendOn) return hold("send_date_is_not_a_phoenix_calendar_date");

  // Rule 4: identity first. Nothing else is worth checking if we do not know
  // who this is, and its reasons are reported verbatim so the run says which
  // layer refused.
  if (!identity.allowed) return hold(...identity.reasons);

  if (!text(recipient.accountId)) return hold("account_id_missing");
  if (!text(recipient.contactId)) return hold("no_usable_contact_id");
  // The ladder planner resolved the contact too. If the two disagree, something
  // upstream changed between planning and now; that is a hold, not a choice.
  if (planned.contactId !== recipient.contactId) return hold("contact_changed_since_planning");

  // Rule 3: the cutoff, checked here as well as in the query.
  if (!ladderInvoiceIsInsideCutoff(invoice.issuedOn)) {
    return hold("invoice_issued_before_the_collections_cutoff");
  }

  if (!text(invoice.invoiceId)) return hold("invoice_id_missing");
  if (!text(invoice.invoiceNumber)) return hold("invoice_number_missing");
  if (!Number.isSafeInteger(invoice.balanceMinor) || invoice.balanceMinor <= 0) {
    return hold("invoice_balance_is_not_a_positive_amount");
  }
  const dueOn = typeof invoice.dueOn === "string" ? invoiceCalendarDate(invoice.dueOn) : null;
  if (dueOn === null) return hold("due_date_unreadable");
  if (!Number.isSafeInteger(invoice.dayPastDue) || invoice.dayPastDue < 1) return hold("day_past_due_unusable");

  // Rule 1: the same words on both channels, asserted rather than assumed.
  if (!text(planned.body)) return hold("body_missing");
  if (!ladderEmailMatchesText(planned.email ?? null, planned.body)) {
    return hold("email_body_is_not_the_text_body");
  }
  // Only a rung that actually delivers an email needs a subject. Day 30 is text
  // only, so demanding one there would hold a rung for lacking something the
  // written policy never asked it to have.
  const policyWantsEmail = ladderCustomerChannels(invoice.dayPastDue).includes("email");
  if (policyWantsEmail && !text(planned.email?.subject)) return hold("email_subject_missing");

  // The channels come from the delivery policy, not from the caller, so a rung
  // cannot be talked into delivering something it does not deliver.
  const policyChannels = ladderCustomerChannels(invoice.dayPastDue);
  if (policyChannels.length === 0) return hold("this_day_is_not_a_customer_message_rung");
  const declared = Array.isArray(planned.channels) ? [...planned.channels] : [];
  if (declared.length !== policyChannels.length
      || !policyChannels.every(channel => declared.includes(channel))) {
    return hold("planned_channels_do_not_match_the_delivery_policy");
  }

  const destinations: Record<CatchupChannel, string | null> = {
    sms: text(recipient.ghlPhone) ? recipient.ghlPhone.trim() : null,
    email: text(recipient.ghlEmail) ? recipient.ghlEmail.trim() : null,
  };

  const reservation = (channel: CatchupChannel) => Object.freeze({
    invoiceId: invoice.invoiceId,
    invoiceNumber: invoice.invoiceNumber,
    dayPastDue: invoice.dayPastDue,
    dueOn,
    balanceMinor: invoice.balanceMinor,
    eventKey: eventKey({
      accountId: recipient.accountId, invoiceId: invoice.invoiceId,
      dayPastDue: invoice.dayPastDue, audience: "homeowner", channel,
    }),
  });

  const sends: LadderSend[] = [];
  for (const channel of policyChannels) {
    // An explicit opt-out is final on that channel, whatever else is true.
    if (channel === "sms" && recipient.smsOptedOut) {
      heldChannels.push({ channel, reason: "contact_opted_out_of_sms" });
      continue;
    }
    if (channel === "email" && recipient.emailOptedOut) {
      heldChannels.push({ channel, reason: "contact_opted_out_of_email" });
      continue;
    }
    // Rule 5, second half: the email holds cleanly while the domain is unverified.
    if (channel === "email") {
      const domainHold = ladderEmailSendingHold();
      if (domainHold) { heldChannels.push({ channel, reason: domainHold }); continue; }
    }
    // Rule 5, first half: the address has to be one GoHighLevel actually holds.
    const destination = destinations[channel];
    if (!destination) {
      heldChannels.push({ channel,
        reason: channel === "sms" ? "no_phone_on_the_ghl_contact" : "no_email_on_the_ghl_contact" });
      continue;
    }
    sends.push(Object.freeze({ channel, destination, reservations: Object.freeze([reservation(channel)]) }));
  }

  if (sends.length === 0) {
    return hold("every_channel_is_held", ...heldChannels.map(row => `${row.channel}:${row.reason}`));
  }

  const action: LadderSendAction = Object.freeze({
    state: "send" as const,
    jobberClientId: recipient.jobberClientId,
    clientName: recipient.clientName,
    contactId: recipient.contactId,
    body: planned.body,
    subject: planned.email?.subject ?? "",
    covers: Object.freeze([invoice.invoiceNumber]),
    sends: Object.freeze(sends),
  });

  return Object.freeze({
    state: "send", action, sends: Object.freeze(sends),
    reasons: sorted(reasons),
    heldChannels: Object.freeze(heldChannels.map(row => Object.freeze({ ...row }))),
  });
}
