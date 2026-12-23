/**
 * The text and email that tell the office an internal step is waiting.
 *
 * WHY THIS EXISTS ALONGSIDE THE TASK
 *   The printed protocol says the office is TEXTED AND EMAILED. On 2026-11-18
 *   the account owner chose a task instead, because a notification arrives and
 *   can be missed while a task stays until someone closes it. Both are now
 *   true: the task is the record of work, and this alert is the nudge that
 *   makes someone look at it. The task remains the thing that cannot be lost.
 *
 * HOW DUPLICATES ARE AVOIDED
 *   An alert is only ever built for a task that was JUST CREATED AND CONFIRMED.
 *   Task creation is itself deduplicated by title against the contact's
 *   existing tasks, so the alert inherits that exactly-once behaviour without
 *   needing a ledger row of its own. If the task already existed, or its
 *   creation could not be confirmed, no alert is built. A nudge for a task that
 *   may not exist would send somebody looking for nothing.
 *
 * WHY THE TWO HALVES ARE INDEPENDENT HERE, UNLIKE A CUSTOMER'S PAIR
 *   A customer's text and email are one message and must never disagree, so a
 *   broken half holds both. The office's risk is the opposite: the danger is
 *   that nobody hears at all. So a missing phone number holds only the text and
 *   the email still goes. This is deliberate, and it is the one rule that
 *   differs from the customer path.
 *
 * NOTHING HERE SENDS. It builds a request and says why it cannot. The caller
 * holds the one credential and makes at most one attempt per half.
 */
import { createHash } from "node:crypto";
import { internalTaskDay, type InternalTaskKind } from "./notification-internal-task";

export const INTERNAL_ALERT_CONTRACT = Object.freeze({
  baseUrl: "https://services.leadconnectorhq.com",
  version: "2021-07-28",
  sendPath: "/conversations/messages",
  writeScope: "conversations/message.write",
  maximumAttempts: 1,
  automaticRetry: false,
} as const);

export type InternalAlertChannel = "sms" | "email";

export type InternalAlertRecipient = Readonly<{
  /** The office contact in GoHighLevel the alert is sent to. */
  contactId: string;
  /** Null when the contact carries no usable number: the text half then holds. */
  phone: string | null;
  email: string | null;
  displayName: string;
  approvalRef: string;
}>;

export type InternalAlertRequest = Readonly<{
  kind: InternalTaskKind;
  channel: InternalAlertChannel;
  recipient: InternalAlertRecipient;
  invoiceNumber: string;
  balanceMinor: number;
  currency: string;
  dueOn: string;
}>;

export type InternalAlertDescriptor = Readonly<{
  method: "POST";
  url: string;
  channel: InternalAlertChannel;
  destination: string;
  subject: string | null;
  text: string;
  serializedBody: string;
  bodyHash: string;
}>;

export type InternalAlertConstruction = Readonly<{
  state: "constructed_disabled" | "held";
  reasons: readonly string[];
  descriptor: InternalAlertDescriptor | null;
}>;

/**
 * One line per step, in the office's own words. Each says what is waiting and
 * that the system has not acted, so nobody reads an alert as a done thing.
 */
const ALERT_LINES: Readonly<Record<InternalTaskKind, string>> = Object.freeze({
  "day15-late-fee": "is 15 days past due. The 3% late fee needs adding in Jobber if the policy applies.",
  "day21-call": "is 21 days past due. It is time to call the customer about it.",
  "day30-remove-from-schedule": "is 30 days past due. A decision is needed on removing them from the schedule.",
  "day35-collections": "is 35 days past due. A decision is needed on taking it to collections.",
});

const E164 = /^\+[1-9]\d{7,14}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const ID = /^[A-Za-z0-9_-]{10,64}$/;

function money(minor: number, currency: string): string | null {
  if (!Number.isSafeInteger(minor) || minor < 0 || !/^[A-Z]{3}$/.test(currency)) return null;
  return `${currency} ${(minor / 100).toFixed(2)}`;
}

/**
 * Build one half of the office alert, or say why it cannot be built.
 * A held half NEVER blocks the other half, and never blocks the task.
 */
export function constructInternalAlert(request: InternalAlertRequest): InternalAlertConstruction {
  const held = (...reasons: string[]): InternalAlertConstruction =>
    Object.freeze({ state: "held" as const, reasons: Object.freeze(reasons), descriptor: null });

  const line = Object.hasOwn(ALERT_LINES, request?.kind ?? "") ? ALERT_LINES[request.kind] : null;
  if (!line) return held("alert_kind_unknown");
  if (request.channel !== "sms" && request.channel !== "email") return held("alert_channel_unknown");

  const recipient = request.recipient;
  if (!recipient?.contactId || !ID.test(recipient.contactId)) return held("office_contact_unusable");
  if (!recipient.displayName?.trim()) return held("office_recipient_unnamed");
  if (!recipient.approvalRef?.trim()) return held("office_recipient_not_approved");

  const invoiceNumber = request.invoiceNumber?.trim();
  if (!invoiceNumber) return held("invoice_number_missing");
  const amount = money(request.balanceMinor, request.currency);
  if (!amount) return held("balance_unusable");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(request.dueOn ?? "")) return held("due_date_unusable");

  // The day is taken from the task kind, never from the caller, so an alert can
  // never name a different day than the task it accompanies.
  const day = internalTaskDay(request.kind);
  if (day == null) return held("alert_kind_has_no_day");

  const text = `Flexx: invoice #${invoiceNumber} (${amount}) ${line}`
    + ` A task for this is in ${recipient.displayName}'s list. Nothing has been changed automatically.`;

  let destination: string, subject: string | null = null, payload: Record<string, unknown>;
  if (request.channel === "sms") {
    // No number means no text. The email half is unaffected, and so is the task.
    if (!recipient.phone) return held("office_contact_has_no_phone");
    if (!E164.test(recipient.phone)) return held("office_phone_not_e164");
    destination = recipient.phone;
    payload = { type: "SMS", contactId: recipient.contactId, toNumber: destination, message: text };
  } else {
    if (!recipient.email) return held("office_contact_has_no_email");
    if (!EMAIL.test(recipient.email)) return held("office_email_unusable");
    destination = recipient.email;
    subject = `Flexx day ${day}: invoice #${invoiceNumber} needs the office`;
    payload = {
      type: "Email", contactId: recipient.contactId, emailTo: destination, subject,
      // The email carries the text's exact words, then the detail a screen can
      // show and a text cannot. It never says something the text does not.
      html: `<p>${text}</p><ul>`
        + `<li>Invoice: #${invoiceNumber}</li>`
        + `<li>Balance: ${amount}</li>`
        + `<li>Day ${day} fell on: ${request.dueOn}</li>`
        + `<li>Task owner: ${recipient.displayName}</li>`
        + `</ul>`,
    };
  }

  const serializedBody = JSON.stringify(payload);
  return Object.freeze({
    state: "constructed_disabled" as const,
    reasons: Object.freeze([]),
    descriptor: Object.freeze({
      method: "POST" as const,
      url: INTERNAL_ALERT_CONTRACT.baseUrl + INTERNAL_ALERT_CONTRACT.sendPath,
      channel: request.channel, destination, subject, text, serializedBody,
      bodyHash: createHash("sha256").update(text).digest("hex"),
    }),
  });
}

/** Both halves of one step's alert, each independently held or ready. */
export function constructInternalAlertPair(
  request: Omit<InternalAlertRequest, "channel">
): Readonly<{ sms: InternalAlertConstruction; email: InternalAlertConstruction }> {
  return Object.freeze({
    sms: constructInternalAlert({ ...request, channel: "sms" }),
    email: constructInternalAlert({ ...request, channel: "email" }),
  });
}
