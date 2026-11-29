/**
 * THE LADDER'S SEND PATH: everything between "here is live data" and "a message
 * went out", and the switches that keep it off.
 *
 * `scripts/ladder-morning-cron.ts` has reported what the ladder WOULD do since
 * 2026-11-19 and could not send, by design - it imports no credential and no
 * transport. This module is the half that can, and it is off by default.
 *
 * FOUR THINGS HAVE TO BE TRUE BEFORE ANYTHING IS SENT, and each is a separate
 * refusal with its own reason:
 *
 *   1. `mode` is exactly "send". Absent, misspelled or anything else plans.
 *   2. Reviewed senders are INJECTED. There is deliberately no path that reads
 *      a sender approval out of the environment; see `catchup-runner.ts` for
 *      the reasoning, which is the same here. A variable is not a person.
 *   3. A ledger, a live re-read and a single-attempt transport are all present.
 *   4. The hold list is configured. It fails closed, so an unset list holds
 *      every customer rather than letting them through.
 *
 * THE PER-CUSTOMER CAP IS ENFORCED IN TWO PLACES, NOT ONE.
 *
 *   Here, per run: a contact that has already been attempted on a channel in
 *   this run is refused on that channel. This catches the case the ledger
 *   cannot - two Jobber client records resolving to ONE GoHighLevel contact,
 *   which has already happened on this board - because the ledger's per-contact
 *   index is keyed on the contact and the day, and two different invoices under
 *   one contact would otherwise each look like a first message.
 *
 *   And durably, in the ledger: `@@unique([accountId, contactId, scheduledOn,
 *   channel])` means one text and one email per contact per calendar day, and
 *   `@@unique([accountId, invoiceId, dayPastDue, audience, channel])` means the
 *   same invoice can never be messaged twice at the same rung. Those indexes
 *   survive a crash, a redeploy and a second concurrent run; the in-run set
 *   does not. Both exist because they promise different things.
 *
 * WHICH INVOICE CARRIES THE DAY'S PAIR is NOT decided here. A customer with
 * three overdue invoices must get one message, not three, and the choice of
 * which one is `lib/reminder-daily-plan.ts`'s - furthest-along rung, then
 * longest overdue, then lowest invoice number. The caller applies it before
 * handing rows to this runner; this runner only refuses a second attempt.
 *
 * NEVER A RETRY. A message has no idempotency key, so a replay is a second
 * message to a customer. A timeout, a 429 and a 500 are all final.
 */
import { dispatchCatchupSend, type CatchupDispatchIO, type CatchupDispatchResult,
  type CatchupSendContext } from "./catchup-dispatch";
import type { CatchupChannel } from "./catchup-plan";
import { ladderEmailSendingHold, LADDER_EMAIL_SENDER, LADDER_SMS_SENDER } from "./notification-ladder-sender-policy";
import type { GhlConstructionReview, GhlRecipientResult, GhlSenderReview } from "./notification-ghl-contract";
import type { LadderSendDecision } from "./ladder-send-plan";

/** The one mode string that permits a send. Absent means plan. */
export const LADDER_SEND_MODE = "send" as const;
/** The deployment switch, named here so the report can print it verbatim. */
export const LADDER_SEND_MODE_VARIABLE = "FLEXX_LADDER_SEND_MODE" as const;

/** Everything a real send needs that this module cannot produce itself. */
export type LadderReviewedSenders = Readonly<{
  accountId: string;
  locationId: string;
  sms: Readonly<{ senderReview: GhlSenderReview; review: GhlConstructionReview; smsReceiptSuffixPolicy: unknown }>;
  email: Readonly<{ senderReview: GhlSenderReview; review: GhlConstructionReview }>;
}>;

export type LadderSendDependencies = Readonly<{
  io: CatchupDispatchIO;
  /** The consent read for one contact on one channel, live, per channel. */
  readRecipient(contactId: string, channel: CatchupChannel): Promise<GhlRecipientResult>;
  senders: LadderReviewedSenders;
}>;

/** One customer's rung, as the caller hands it over. */
export type LadderSendCandidate = Readonly<{
  decision: LadderSendDecision;
  /** For the report only. Never a destination, never a contact id. */
  report: Readonly<{
    clientName: string | null;
    invoiceNumber: string;
    balanceMinor: number;
    dayPastDue: number;
    dueOn: string | null;
  }>;
}>;

export type LadderSendOutcome =
  | CatchupDispatchResult
  | Readonly<{ state: "not_attempted"; channel: CatchupChannel | null; reasons: readonly string[] }>;

export type LadderSendReport = Readonly<{
  state: "planned" | "sent" | "held";
  sendDate: string;
  rows: readonly Readonly<{
    clientName: string | null;
    invoiceNumber: string;
    balanceMinor: number;
    dayPastDue: number;
    dueOn: string | null;
    /** The channels this rung would attempt, after every hold. */
    channels: readonly CatchupChannel[];
    /** Channels held with their own reason, the pair completed later. */
    heldChannels: readonly Readonly<{ channel: CatchupChannel; reason: string }>[];
    /** Why nothing at all would go out, when that is the answer. */
    holdReasons: readonly string[];
    outcomes: readonly LadderSendOutcome[];
  }>[];
  summary: Readonly<{
    customers: number; wouldMessage: number; held: number;
    texts: number; emails: number;
    sent: number; refused: number; incomplete: number; notAttempted: number;
  }>;
  reasons: readonly string[];
}>;

const sorted = (values: readonly string[]) => Object.freeze([...new Set(values)].sort());

/**
 * What is still missing before the ladder can send, in plain terms.
 *
 * Printed by the runner on every run, so "why did nothing go out" is answered
 * without reading code.
 */
export function ladderSendReadiness(
  env: Record<string, string | undefined> = process.env,
): Readonly<{ sendingEnabled: boolean; missing: readonly string[]; notes: readonly string[] }> {
  const missing: string[] = [];
  if (env[LADDER_SEND_MODE_VARIABLE] !== LADDER_SEND_MODE) {
    missing.push(`${LADDER_SEND_MODE_VARIABLE}=${LADDER_SEND_MODE}`);
  }
  missing.push("reviewed_sms_sender_and_construction_review (injected, never from the environment)");
  missing.push("reviewed_email_sender_and_construction_review (injected, never from the environment)");
  const domain = ladderEmailSendingHold();
  const notes = [
    `sms sender ${LADDER_SMS_SENDER.number}, approved ${LADDER_SMS_SENDER.approvalRef}`,
    `email sender ${LADDER_EMAIL_SENDER.address}, sending domain verified: ${LADDER_EMAIL_SENDER.sendingDomainVerified}`,
    ...(domain ? [`every email half holds with "${domain}" until a person verifies the domain in the GoHighLevel UI`] : []),
  ];
  return Object.freeze({
    sendingEnabled: env[LADDER_SEND_MODE_VARIABLE] === LADDER_SEND_MODE,
    missing: Object.freeze(missing), notes: Object.freeze(notes),
  });
}

/**
 * Runs one day's ladder sends.
 *
 * `mode` omitted or anything but "send" produces the full report and touches
 * nothing. In "send" mode a missing dependency is a HELD run with a reason,
 * never a silent downgrade to planning and never a partial send.
 */
export async function runLadderSends(input: Readonly<{
  candidates: readonly LadderSendCandidate[];
  sendDate: string;
  mode?: string;
  dependencies?: LadderSendDependencies;
}>): Promise<LadderSendReport> {
  const sendDate = input?.sendDate ?? "";
  const candidates = Array.isArray(input?.candidates) ? input.candidates : [];

  type Row = LadderSendReport["rows"][number];
  const rows: Row[] = [];

  const base = (candidate: LadderSendCandidate, outcomes: readonly LadderSendOutcome[]): Row => Object.freeze({
    clientName: candidate.report?.clientName ?? null,
    invoiceNumber: candidate.report?.invoiceNumber ?? "",
    balanceMinor: candidate.report?.balanceMinor ?? 0,
    dayPastDue: candidate.report?.dayPastDue ?? 0,
    dueOn: candidate.report?.dueOn ?? null,
    channels: Object.freeze((candidate.decision?.sends ?? []).map(send => send.channel)),
    heldChannels: Object.freeze((candidate.decision?.heldChannels ?? []).map(held => Object.freeze({ ...held }))),
    holdReasons: sorted(candidate.decision?.state === "hold" ? candidate.decision.reasons : []),
    outcomes: Object.freeze([...outcomes]),
  });

  const finish = (state: LadderSendReport["state"], reasons: readonly string[]): LadderSendReport => {
    let wouldMessage = 0, held = 0, texts = 0, emails = 0;
    let sent = 0, refused = 0, incomplete = 0, notAttempted = 0;
    for (const row of rows) {
      if (row.channels.length) wouldMessage += 1; else held += 1;
      for (const channel of row.channels) { if (channel === "sms") texts += 1; else emails += 1; }
      for (const outcome of row.outcomes) {
        if (outcome.state === "sent") sent += 1;
        else if (outcome.state === "refused") refused += 1;
        else if (outcome.state === "incomplete") incomplete += 1;
        else notAttempted += 1;
      }
    }
    return Object.freeze({
      state, sendDate, rows: Object.freeze(rows),
      summary: Object.freeze({
        customers: rows.length, wouldMessage, held, texts, emails,
        sent, refused, incomplete, notAttempted,
      }),
      reasons: sorted(reasons),
    });
  };

  const planOnly = (reason: string, state: LadderSendReport["state"]): LadderSendReport => {
    rows.length = 0;
    for (const candidate of candidates) {
      const channels: readonly { channel: CatchupChannel }[] = candidate.decision?.sends ?? [];
      rows.push(base(candidate, channels.map(send => Object.freeze({
        state: "not_attempted" as const, channel: send.channel, reasons: Object.freeze([reason]),
      }))));
    }
    return finish(state, [reason]);
  };

  if (input?.mode !== LADDER_SEND_MODE) return planOnly("plan_mode", "planned");

  const d = input.dependencies;
  if (!d) return planOnly("trusted_dependencies_required", "held");
  if (!d.io?.ledger || typeof d.io.confirmStillDue !== "function" || typeof d.io.attemptSend !== "function") {
    return planOnly("dispatch_io_incomplete", "held");
  }
  if (typeof d.readRecipient !== "function") return planOnly("consent_reader_required", "held");
  const s = d.senders;
  if (!s?.accountId || !s?.locationId || !s?.sms?.senderReview || !s?.sms?.review
      || s?.sms?.smsReceiptSuffixPolicy === undefined || !s?.email?.senderReview || !s?.email?.review) {
    return planOnly("reviewed_senders_required", "held");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(sendDate)) return planOnly("send_date_malformed", "held");

  /** One text and one email per contact per run. See the header. */
  const usedByContact = new Map<string, Set<CatchupChannel>>();

  for (const candidate of candidates) {
    const decision = candidate.decision;
    if (!decision || decision.state !== "send" || !decision.action) {
      rows.push(base(candidate, []));
      continue;
    }
    const action = decision.action;
    const outcomes: LadderSendOutcome[] = [];

    for (const send of decision.sends) {
      const used = usedByContact.get(action.contactId) ?? new Set<CatchupChannel>();
      if (used.has(send.channel)) {
        outcomes.push(Object.freeze({ state: "not_attempted" as const, channel: send.channel,
          reasons: Object.freeze([`contact_already_messaged_on_${send.channel}_this_run`]) }));
        continue;
      }

      let recipient: GhlRecipientResult;
      try {
        recipient = await d.readRecipient(action.contactId, send.channel);
      } catch {
        outcomes.push(Object.freeze({ state: "refused" as const, channel: send.channel,
          reasons: Object.freeze(["consent_read_failed"]) }));
        continue;
      }

      const context: CatchupSendContext = Object.freeze({
        accountId: s.accountId, locationId: s.locationId,
        senderReview: send.channel === "sms" ? s.sms.senderReview : s.email.senderReview,
        review: send.channel === "sms" ? s.sms.review : s.email.review,
        recipient, scheduledOn: sendDate,
        ...(send.channel === "sms" ? { smsReceiptSuffixPolicy: s.sms.smsReceiptSuffixPolicy } : {}),
      });

      const outcome = await dispatchCatchupSend(action, send, context, d.io);
      outcomes.push(outcome);
      // Any outcome that reached the provider burns the channel for this run, so
      // a later pass over the same batch cannot smuggle in a retry.
      if (outcome.state === "sent" || outcome.state === "incomplete") {
        used.add(send.channel);
        usedByContact.set(action.contactId, used);
      }
    }

    rows.push(base(candidate, outcomes));
  }

  return finish("sent", []);
}
