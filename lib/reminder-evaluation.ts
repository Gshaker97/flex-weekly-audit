import { INVOICE_TIME_ZONE, addInvoiceCalendarDays, invoiceReminderClock, invoiceReminderMilestones } from "./invoice-reminder-clock";
import { resolveServiceType, serviceTypeIsConfirmed, type ServiceTypeResolution } from "./reminder-service-type";
import { day15EmailAmountsArePositive, day15EmailIssueWindow } from "./reminder-email-window";
import { classifyLinkedJobRework } from "./reminder-rework-notes";
import type { LinkedJobsResult } from "./reminder-job-notes-source";
import { nativeSmsOverlapHolds, type NativeSmsAttestation } from "./reminder-native-sms-overlap";
import { chooseDestinationByAddress, type AddressParts } from "./reminder-destination-address";
import { invoiceSettlement, NEVER_COLLECT_STATUSES } from "./invoice-settlement";

/**
 * Evaluate-only reminder runner.
 *
 * It answers one question: if reminders were live right now, who would get one
 * and who would be held, and why. It has no send path and no GoHighLevel write
 * path at all — not a disabled one, not a gated one. Making it send would mean
 * adding code, not flipping a flag.
 *
 * Deliberate properties:
 *  - 09:00–09:15 America/Phoenix only, and no catch-up. A milestone whose day
 *    has passed is reconciled by a person, never replayed.
 *  - Every candidate is verified against a fresh per-invoice source read. The
 *    cache decides nothing.
 *  - Service type must be confirmed by Jobber AND corroborated. Unknown,
 *    one-sided or contradictory holds; it never falls back to maintenance.
 *  - Two or more exactly-matching destination contacts hold. Nothing is merged.
 *  - The two reviewed exclusions must be verified before anything is reported as
 *    sendable, independently of every other check.
 *  - A reminder GoHighLevel already sent is suppressed per channel, keyed on the
 *    exact triple (this invoice, today's milestone day, channel). Attribution is
 *    stated by the reader, never inferred from due-date arithmetic. A reminder
 *    for a different invoice suppresses nothing. Ambiguous attribution, an
 *    unconfirmed attempt, an unknown channel or milestone, history that could
 *    not be read in full, and history that could not be read at all all hold.
 *    Missing history is unknown history, never "nothing was sent".
 */
const OPEN_STATUSES = new Set(["awaiting_payment", "past_due"]);
/**
 * RETIRED 2026-11-28. This used to be `new Set(["paid", "void", "bad_debt"])`
 * and anything in it was reported as "no longer owes", whatever the balance
 * said. Jobber leaves `paid` on an invoice after a refund reverses the card
 * payment and after a part payment, so that set quietly took every one of
 * those off the ladder: #6830 came back `status=paid balance=6000` - $60 still
 * owing - and was reported settled. The one correct rule lives in
 * `lib/invoice-settlement.ts` and is imported instead of restated here.
 *
 * `void` and `bad_debt` keep their old answer: they are off the books and are
 * never chased whatever the balance is, which `NEVER_COLLECT_STATUSES` says in
 * one place for the whole codebase.
 */
/** Compared case-insensitively; the GHL client reports stage names lowercased. */
const OVERDUE_STAGE = "invoice overdue";
/** The only milestone the Day 15 email path can ever reach. */
const DAY15 = 15;
export const ARIZONA_WINDOW_START_HOUR = 9;
export const ARIZONA_WINDOW_MINUTES = 15;

export type ReminderDecision = "eligible" | "held" | "not_due" | "no_longer_owes" | "window_passed";

export interface ReminderCandidate {
  jobberInvoiceId: string;
  invoiceNumber: string | null;
  clientName: string | null;
  jobberClientId: string | null;
  email: string | null;
  phone: string | null;
}
export interface SourceInvoice {
  invoiceStatus: string | null;
  totalCents: number | null;
  balanceCents: number | null;
  issuedDate: string | null;
  dueDate: string | null;
  clientId: string | null;
  clientTags: readonly string[] | null;
  lineItemNames: readonly string[] | null;
  /**
   * Every email address Jobber holds on the invoice's client, lowercased, as
   * read live in this same decision. `null` means the list could not be read.
   *
   * WHY. Until this existed, the Day 15 email destination came from a
   * GoHighLevel contact matched on the CACHED customer email or phone, and
   * nothing compared it with the address Jobber actually bills. A phone-only
   * match could therefore produce an email address Jobber has never held. Jobber
   * decides who owes; it also decides where the bill goes.
   */
  clientBillingEmails?: readonly string[] | null;
  /**
   * Every service address Jobber holds for the client that owns this invoice,
   * read live in this same decision. `null` means they could not be read.
   *
   * WHY. Several GoHighLevel contacts match one email whenever a customer is
   * several Jobber clients, one per service address — measured 2026-11-18, 32
   * emails in this account cover more than one client. The address is the only
   * thing that says which contact is this invoice's. Unreadable is not "none".
   */
  clientPropertyAddresses?: readonly AddressParts[] | null;
}
export interface DestinationContact {
  /**
   * The contact's Email opt-out status, exactly as GoHighLevel returns it, or
   * null when GoHighLevel carries no Email entry at all.
   *
   * MIRRORS THE SEND PATH. notification-ghl-contract.ts allows an email only
   * when this reads "inactive". A missing entry is `channel_dnd_unknown` there
   * and holds; the "omitted means no override" allowance is SMS-only and does
   * not extend to email. Without this field the evaluation would call a contact
   * eligible that the sender would refuse.
   */
  emailDndStatus?: string | null;
  id: string;
  tags: readonly string[];
  dnd: boolean;
  phone: string | null;
  email: string | null;
  /** Compared with the Jobber property address to break an email/phone tie. */
  street1?: string | null;
  city?: string | null;
  postalCode?: string | null;
}
export interface DestinationCard { id: string; stage: string | null; status: string | null }

export type SendChannel = "email" | "sms";

/**
 * One message GoHighLevel (or anything else) may already have sent.
 *
 * `attribution` is the only thing that ties a message to an invoice, and it is
 * stated by the reader, never inferred here from due-date arithmetic:
 *  - "exact"            the enrollment or message evidence names THIS invoice
 *  - "other_invoice"    the evidence names a DIFFERENT invoice; it suppresses nothing
 *  - "predates_invoice" the message was reliably sent STRICTLY BEFORE the invoice's
 *                       issue day in Phoenix, so it cannot be about this invoice.
 *                       It still HOLDS unless the caller opts in with
 *                       `priorSendIgnoresPreIssueMessages`, in which case it is
 *                       dropped exactly like "other_invoice".
 *  - "ambiguous"        the evidence cannot be tied to one invoice; it holds
 * `confirmed` is false when it is not certain the message actually went out.
 */
export interface PriorSend {
  messageId: string;
  channel: SendChannel | null;
  milestoneDay: number | null;
  attribution: "exact" | "other_invoice" | "predates_invoice" | "ambiguous";
  confirmed: boolean;
}

/** `complete` false means the history could not be read in full. That holds. */
export interface SendHistory {
  complete: boolean;
  incompleteReason?: string | null;
  sends: readonly PriorSend[];
}

export interface ReminderEvaluationReaders {
  /** Fresh single-invoice source read. null means unreadable, which holds. */
  readInvoice(jobberInvoiceId: string): Promise<SourceInvoice | null>;
  /** EVERY exactly-matching contact, so ambiguity is visible rather than guessed away. */
  matchContacts(candidate: ReminderCandidate): Promise<readonly DestinationContact[]>;
  cardsForContact(contactId: string): Promise<readonly DestinationCard[]>;
  /**
   * Everything already sent for this invoice's owner. OPTIONAL on the type so
   * existing callers still compile, but a caller that omits it gets a hold on
   * every milestone: missing history is treated as unknown history, never as
   * "nothing was sent".
   */
  sendHistory?(candidate: ReminderCandidate,
    context?: {
      issuedDate: string | null;
      /**
       * This invoice's due date, so a legacy message that states only how many
       * days past due it was ("your invoice is 10 days past due") can be tied
       * to the invoice it is actually about. Those texts name no invoice number
       * and no amount, so the day count is the only thing in them that
       * identifies an invoice. null leaves every such message ambiguous, which
       * holds.
       */
      dueDate?: string | null;
      /**
       * The contact the evaluation settled on, when several matched the email
       * or phone and the Jobber property address resolved which one. Without
       * it the reader cannot read a history at all for those rows, because it
       * would not know whose history to read. The reader still verifies this id
       * is one of the exact matches; it is a tie-break, not a free choice.
       */
      contactId?: string | null;
    }): Promise<SendHistory | null>;
  /**
   * Every job Jobber links to this invoice, with each job's own notes. Required
   * by the Day 15 email path: the warranty / no-charge rule is re-read from
   * Jobber at decision time rather than trusted from a cache. OPTIONAL on the
   * type so existing callers compile, but a caller that omits it gets a hold.
   */
  linkedJobText?(candidate: ReminderCandidate): Promise<LinkedJobsResult | null>;
}

export interface ReminderEvaluationRow {
  jobberInvoiceId: string;
  invoiceNumber: string | null;
  clientName: string | null;
  decision: ReminderDecision;
  holds: string[];
  category: string | null;
  categorySource: string | null;
  categoryEvidence: string | null;
  daysPastDue: number | null;
  balanceCents: number | null;
  /** Source invoice total. Reported so a $0 invoice is visible, not just held. */
  totalCents: number | null;
  /** Issue date as the SOURCE reports it, so date-scoped policy need not trust the cache. */
  sourceIssuedDate: string | null;
  /** Warranty / no-charge verdict from the linked job, on the Day 15 email path. */
  reworkVerdict: "excluded" | "hold" | "clear" | null;
  reworkReason: string | null;
  milestoneDay: number | null;
  audience: string | null;
  /**
   * How many unpaid invoices this owner has. Reporting only: it no longer holds
   * the row, because the daily plan caps delivery per customer.
   */
  unpaidInvoicesForOwner: number | null;
  /**
   * True when no ladder milestone falls today and the row was admitted anyway
   * because the invoice is simply past due. See `pastDueCatchUp`.
   */
  pastDueCatchUp: boolean;
  /** Per-channel outcome for today's milestone. Empty when no milestone is due. */
  channels: { channel: SendChannel; decision: "eligible" | "suppressed"; reason: string | null }[];
}
export interface ReminderEvaluationPlan {
  mode: "evaluate";
  state: "completed" | "outside_window";
  phoenixDate: string | null;
  exclusionsVerified: boolean;
  /** Always 0. This module has no send path. */
  sendsAttempted: 0;
  rows: ReminderEvaluationRow[];
  notes: string[];
}

/** Phoenix is UTC−7 year round, but the zone is asked rather than assumed. */
export function phoenixParts(now: Date): { date: string; hour: number; minute: number } | null {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) return null;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: INVOICE_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string) => parts.find(part => part.type === type)?.value;
  const [year, month, day, hour, minute] = ["year", "month", "day", "hour", "minute"].map(get);
  if (!year || !month || !day || hour === undefined || minute === undefined) return null;
  return { date: `${year}-${month}-${day}`, hour: Number(hour), minute: Number(minute) };
}

export function withinArizonaWindow(now: Date): boolean {
  const parts = phoenixParts(now);
  if (!parts) return false;
  return parts.hour === ARIZONA_WINDOW_START_HOUR && parts.minute < ARIZONA_WINDOW_MINUTES;
}

/**
 * Day 10 is owned by the hourly sender wired into lib/sync.ts. This daily
 * runner never sends it, so one milestone can never be sent by two schedules.
 */
export const DAY10_OWNED_BY_HOURLY_SENDER = 10;
/**
 * The milestone day stamped on a past-due catch-up. Deliberately not 10, 15 or
 * 21: it must never be mistaken for a ladder step in the send ledger, and it
 * gives the catch-up its own suppression key so one catch-up text and one
 * catch-up email per invoice is all that can ever go out.
 */
export const PAST_DUE_CATCH_UP_DAY = 0;

/** True once 09:15 Phoenix has passed on the current Phoenix day. */
export function arizonaWindowPassed(now: Date): boolean {
  const parts = phoenixParts(now);
  if (!parts) return false;
  return parts.hour > ARIZONA_WINDOW_START_HOUR ||
    (parts.hour === ARIZONA_WINDOW_START_HOUR && parts.minute >= ARIZONA_WINDOW_MINUTES);
}

export async function evaluateReminders(input: {
  candidates: readonly ReminderCandidate[];
  readers: ReminderEvaluationReaders;
  now: Date;
  /** The two reviewed Jobber client IDs. Anything other than exactly two is unverified. */
  verifiedExclusions?: readonly string[] | null;
  /** Only a manual review may ignore the window. The scheduled runner never does. */
  ignoreWindow?: boolean;
  /**
   * Chase EVERY invoice that is owed and past due, not only the invoices whose
   * ladder milestone happens to land today. Decided by the account owner
   * 2026-11-23: most overdue invoices sit between milestones, or have passed
   * their last one, and were therefore never chased at all.
   *
   * Opt-in, so every existing caller and every existing test behaves exactly as
   * before. What it does NOT change:
   *  - it never promotes a row that is held for any other reason;
   *  - it never invents a milestone in the past or the future. The synthesized
   *    step is stamped `PAST_DUE_CATCH_UP_DAY` and dated today, so the
   *    prior-send ledger key is (this invoice, catch-up, channel). One text and
   *    one email per invoice, ever — a catch-up does not repeat daily;
   *  - the 09:00 Phoenix window, the opt-out checks, the destination checks and
   *    the one-text-one-email-per-customer-per-day cap all still apply.
   */
  pastDueCatchUp?: boolean;
  /**
   * Which channels a milestone would use. Supplied by the caller on purpose:
   * this module does not decide channel policy. Absent, null or empty holds.
   */
  milestoneChannels?(step: { dayPastDue: number; audience: string }): readonly SendChannel[] | null;
  /**
   * Told the destination this evaluation settled on, for a caller that has to
   * ACT on the result rather than report it.
   *
   * WHY IT IS A CALLBACK AND NOT A FIELD ON THE ROW. Rows are printed to logs
   * and recorded against the run, so they deliberately carry no phone number,
   * no email address and no contact id. A caller that must actually send needs
   * exactly that, and only in memory. Keeping it out here means adding a
   * destination to a row can never be the accidental way a customer's phone
   * number reaches a log file.
   *
   * It fires only once a single contact has been resolved - never for an
   * ambiguous or missing destination - and it is told nothing about whether the
   * row ended up eligible. The caller must still read the row's decision; being
   * told a destination is not permission to use it.
   */
  onDestinationResolved?(detail: Readonly<{
    jobberInvoiceId: string; contactId: string; phone: string | null; email: string | null;
  }>): void;
  /**
   * MIRRORS the send path's `feeClaimFreeDay15` exemption in notification-gate.ts.
   *
   * The day-15 milestone requires the fact `three_percent_fee_applied`. The gate
   * waives exactly that one fact, at day 15, for a homeowner, when the template
   * claims no fee at all. Copy that states no fee makes no claim to prove. Pass
   * true only when the copy being evaluated is that fee-free copy; the waiver
   * applies to no other milestone and no other fact.
   */
  feeClaimFreeDay15?: boolean;
  /**
   * MIRRORS the ledger. `eventKey` in notification-gate.ts is
   * (account, invoice, dayPastDue, audience) and carries NO channel, so for a
   * milestone listed here a confirmed send on ANY channel occupies the single
   * ledger event and the milestone cannot be sent again on another channel.
   *
   * Without this the evaluation is per-channel and disagrees with the send path:
   * a day-15 SMS that already went out would leave the day-15 email looking
   * eligible when the ledger would in fact refuse it.
   */
  channelBlindMilestones?: readonly number[];
  /**
   * The fee-free Day 15 CUSTOMER EMAIL path, and nothing else.
   *
   * Approved 2026-11-18: on this path Jobber alone decides whether the invoice
   * is still owed and whether today is its day 15, so the two GoHighLevel
   * demands that duplicated that decision are not consulted:
   *   - the Invoice Pipeline card's stage and status, and
   *   - service-type corroboration.
   * Neither was ever needed here. The day-15 step is identical in the
   * maintenance and irrigation ladders, so no ladder has to be chosen; and the
   * pipeline board has been frozen since around 2026-10-20, so asking it to
   * confirm an overdue invoice only produced false holds.
   *
   * NOTHING ELSE IS RELAXED. The exact-contact match, the opt-out check and the
   * prior-send checks all still run, and this path adds two of its own: the
   * invoice must be issued inside the programme window, and the linked job's
   * notes must be readable and clear the warranty / no-charge rule. Both are
   * re-read from Jobber here, immediately before any send decision.
   *
   * On this path the only milestone that can ever come due is day 15.
   */
  jobberOnlyDay15Email?: boolean;
  /**
   * Dismiss a past GoHighLevel message ONLY when the reader proved it was sent
   * strictly before this invoice's issue day in Phoenix. Such a message cannot
   * be a reminder for an invoice that did not yet exist.
   *
   * WHAT THIS DOES NOT DO. It does not touch a message that names this invoice,
   * a message sent on the issue day or any day after it, a message whose
   * timestamp could not be read, or a history that could not be read in full.
   * Each of those still holds the row. With this option off — the default —
   * a pre-issue message holds exactly as it does today.
   */
  priorSendIgnoresPreIssueMessages?: boolean;
  /**
   * Refuse to email any contact the legacy GoHighLevel text ladder could also
   * reach. See reminder-native-sms-overlap.ts for why the trigger's tag filter
   * is the gate and why enrolment itself cannot be read through the API.
   *
   * Pass the attestation to RUN the guard. Pass null to run it with no
   * attestation, which holds every row by design. Omit the option entirely and
   * the guard does not run at all, which is how every caller that predates it
   * keeps its current behaviour.
   */
  nativeSmsOverlapAttestation?: NativeSmsAttestation | null;
  /** Published-workflow count read in this same run, when one is available. */
  nativeSmsObservedPublishedWorkflowCount?: number | null;
}): Promise<ReminderEvaluationPlan> {
  const { candidates, readers, now } = input;
  const day15EmailPath = input.jobberOnlyDay15Email === true;
  const nativeSmsGuardRuns = Object.prototype.hasOwnProperty.call(input, "nativeSmsOverlapAttestation");
  const parts = phoenixParts(now);
  const notes: string[] = [];

  const exclusions = Array.isArray(input.verifiedExclusions) ? input.verifiedExclusions.filter(
    (value): value is string => typeof value === "string" && value.trim().length > 0) : [];
  const uniqueExclusions = new Set(exclusions);
  const exclusionsVerified = uniqueExclusions.size === 2;
  if (!exclusionsVerified) {
    notes.push("exclusions_unverified: exactly two reviewed Jobber client IDs are required; live sends stay off");
  }

  if (!input.ignoreWindow && !withinArizonaWindow(now)) {
    return { mode: "evaluate", state: "outside_window", phoenixDate: parts?.date ?? null,
      exclusionsVerified, sendsAttempted: 0, rows: [],
      notes: [...notes, "outside_arizona_window_no_catch_up"] };
  }

  // Invoices per owner, so a customer with several unpaid invoices is held for
  // review instead of the system choosing a per-customer or per-invoice ladder.
  const perOwner = new Map<string, number>();
  for (const candidate of candidates) {
    if (candidate.jobberClientId) {
      perOwner.set(candidate.jobberClientId, (perOwner.get(candidate.jobberClientId) ?? 0) + 1);
    }
  }

  const rows: ReminderEvaluationRow[] = [];
  for (const candidate of candidates) {
    const holds: string[] = [];
    const row: ReminderEvaluationRow = {
      jobberInvoiceId: candidate.jobberInvoiceId, invoiceNumber: candidate.invoiceNumber,
      clientName: candidate.clientName, decision: "held", holds,
      category: null, categorySource: null, categoryEvidence: null,
      daysPastDue: null, balanceCents: null, totalCents: null, sourceIssuedDate: null,
      reworkVerdict: null, reworkReason: null, milestoneDay: null, audience: null,
      unpaidInvoicesForOwner: null, pastDueCatchUp: false,
      channels: [],
    };
    rows.push(row);

    // The two reviewed exclusions are now ENFORCED here, not merely counted.
    // Until 2026-11-23 `verifiedExclusions` was only checked for its length:
    // having exactly two reviewed client IDs configured turned live sends on,
    // but nothing anywhere actually skipped those two clients' invoices. With
    // sending about to be switched on that gap would have messaged the very
    // customers the review set aside, so the check is made real. It runs before
    // anything else, so an excluded client is never even read.
    if (candidate.jobberClientId && uniqueExclusions.has(candidate.jobberClientId)) {
      holds.push("client_excluded_by_review");
      continue;
    }

    const source = await readers.readInvoice(candidate.jobberInvoiceId);
    if (!source) { holds.push("source_invoice_unreadable"); continue; }
    row.balanceCents = source.balanceCents;
    row.totalCents = source.totalCents;
    row.sourceIssuedDate = source.issuedDate;

    const status = (source.invoiceStatus ?? "").toLowerCase();
    const balance = source.balanceCents;

    // SETTLED IS DECIDED BY THE BALANCE, NEVER BY JOBBER'S LABEL ALONE.
    //
    // `invoiceSettlement` is the single definition: a known, collectable status
    // plus readable amounts, and then the balance decides. So an invoice Jobber
    // still labels `paid` while money is sitting on it comes back "owing" and
    // is chased, which is the whole point of this change.
    //
    // "No longer owes money" is reported separately from "not eligible for a
    // reminder". A settled invoice is not a hold; there is nothing to decide.
    const settlement = invoiceSettlement(status, source.totalCents, balance);
    // Off the books, whatever the balance says. Their old answer, unchanged.
    const neverCollect = NEVER_COLLECT_STATUSES.some(
      never => never === status && never !== "draft");
    if (settlement === "settled" || neverCollect) {
      row.decision = "no_longer_owes";
      holds.push(`settled_in_source: status=${status || "unknown"} balance=${balance ?? "unknown"}`);
      continue;
    }
    // A `paid` label with money genuinely outstanding is the one status outside
    // OPEN_STATUSES that may proceed, and only because the amounts proved it.
    // Everything else unknown is still refused by name.
    if (settlement !== "owing" && !OPEN_STATUSES.has(status)) {
      holds.push(`source_status_not_open: ${status || "unknown"}`); continue;
    }
    if (settlement === "owing" && !OPEN_STATUSES.has(status)) {
      // Not a hold. Recorded so a run says plainly which invoices are being
      // chased despite their label, rather than it being invisible.
      notes.push(`chased_despite_${status || "unknown"}_label: #${candidate.invoiceNumber ?? "?"}`
        + ` balance=${balance}`);
    }
    if (typeof balance !== "number" || !Number.isSafeInteger(balance) || balance <= 0) {
      holds.push("source_balance_unknown"); continue;
    }
    // Approved rule: the invoice TOTAL must be positive as well as the balance.
    // A $0 invoice is never a reminder candidate even if a balance appears on
    // it, and a total that could not be read is unknown, never assumed good.
    const amounts = day15EmailAmountsArePositive(source.totalCents, balance);
    if (!amounts.ok) { holds.push(amounts.reason!); continue; }
    if (!source.clientId || !candidate.jobberClientId || source.clientId !== candidate.jobberClientId) {
      holds.push("source_owner_unknown_or_changed"); continue;
    }

    const clock = invoiceReminderClock(source.issuedDate, source.dueDate, now);
    if (!clock) { holds.push("source_dates_unusable"); continue; }
    row.daysPastDue = clock.daysPastDue;

    // An owner with several unpaid invoices is NOT a hold any more, by the
    // account owner's decision of 2026-11-23. It used to hold because nothing
    // chose which of the owner's invoices to chase; `planDailyReminders` now
    // makes that choice downstream and caps delivery at one text and one email
    // per customer per day, so holding here only suppressed the chase for the
    // customers who owe the most. The count stays on the row for review.
    row.unpaidInvoicesForOwner = perOwner.get(candidate.jobberClientId) ?? 0;

    const contacts = await readers.matchContacts(candidate);
    let contactTags: readonly string[] | null = null;
    let soleContactId: string | null = null;
    // Several contacts can match one email or phone because one person may be
    // several Jobber clients, one per service address. Nothing is merged; the
    // address Jobber holds for THIS invoice's client decides, and only when it
    // points at exactly one of them. Anything less still holds.
    const chosen = contacts.length > 1
      ? chooseDestinationByAddress({
          contacts: contacts.map(contact => ({
            id: contact.id, street1: contact.street1,
            city: contact.city, postalCode: contact.postalCode,
          })),
          propertyAddresses: Object.prototype.hasOwnProperty.call(source, "clientPropertyAddresses")
            ? source.clientPropertyAddresses ?? null
            : null,
        })
      : null;
    const resolved = chosen?.contactId
      ? contacts.filter(contact => contact.id === chosen.contactId)
      : contacts;
    if (contacts.length === 0) {
      holds.push("no_exact_destination_contact");
    } else if (resolved.length !== 1) {
      // Not merged, not guessed. Held, with the count and the reason visible.
      holds.push(`ambiguous_destination_contacts: ${contacts.length} exact matches, not merged` +
        (chosen ? ` (${chosen.reason})` : ""));
    } else {
      const contact = resolved[0];
      contactTags = contact.tags;
      soleContactId = contact.id;
      // Handed to the caller in memory only. Never placed on the row, which is
      // logged and recorded. A thrown callback must not change an evaluation.
      try {
        input.onDestinationResolved?.({
          jobberInvoiceId: candidate.jobberInvoiceId, contactId: contact.id,
          phone: contact.phone ?? null, email: contact.email ?? null,
        });
      } catch { /* a caller's bookkeeping failure is not an evaluation outcome */ }
      // The opt-out check is NOT part of the relaxation and always runs.
      if (contact.dnd) holds.push("destination_contact_opted_out");
      // Email consent, read exactly as the sender reads it. Absent is unknown,
      // and unknown is not consent.
      if (day15EmailPath) {
        // The address has to be an address, and it has to be one Jobber bills.
        const destination = typeof contact.email === "string" ? contact.email.trim().toLowerCase() : "";
        if (!destination || !/^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(destination)) {
          holds.push("destination_contact_has_no_email");
        } else if (!Object.prototype.hasOwnProperty.call(source, "clientBillingEmails") ||
            source.clientBillingEmails === null || !Array.isArray(source.clientBillingEmails)) {
          holds.push("jobber_billing_emails_unreadable");
        } else if (!source.clientBillingEmails.length) {
          holds.push("jobber_holds_no_billing_email");
        } else if (!source.clientBillingEmails
            .some(address => typeof address === "string" && address.trim().toLowerCase() === destination)) {
          holds.push("destination_email_not_a_jobber_billing_email");
        }
        const status = typeof contact.emailDndStatus === "string"
          ? contact.emailDndStatus.toLowerCase() : null;
        // Blank is permission to send, by the account owner's decision of
        // 2026-11-18. An explicit opt-out always blocks; a value we cannot read
        // still holds, because unreadable is not blank.
        if (status === "active" || status === "permanent") {
          holds.push("destination_contact_email_opted_out");
        } else if (status !== null && status !== "inactive") {
          holds.push(`destination_contact_email_consent_unknown: ${status}`);
        }
      }
      if (!day15EmailPath) {
        const cards = await readers.cardsForContact(contact.id);
        if (cards.length === 0) holds.push("no_invoice_pipeline_card");
        else if (cards.length > 1) holds.push(`ambiguous_pipeline_cards: ${cards.length}`);
        else {
          if ((cards[0].stage ?? "").toLowerCase() !== OVERDUE_STAGE) holds.push(`card_not_in_overdue_stage: ${cards[0].stage ?? "unknown"}`);
          if (cards[0].status !== "open") holds.push(`card_status_not_open: ${cards[0].status ?? "unknown"}`);
        }
      }
    }

    // Overlap with the legacy GoHighLevel text ladder. Runs on the freshly read
    // contact, in the same decision as the send, so there is no window between
    // the check and the send in which a tag could appear.
    if (nativeSmsGuardRuns) {
      holds.push(...nativeSmsOverlapHolds({
        contactTags,
        contactId: soleContactId,
        attestation: input.nativeSmsOverlapAttestation ?? null,
        now,
        observedPublishedWorkflowCount: input.nativeSmsObservedPublishedWorkflowCount ?? null,
      }));
    }

    // Service type. Jobber decides; GoHighLevel may only corroborate. Anything
    // unknown, one-sided or contradictory holds and no ladder is chosen.
    const service: ServiceTypeResolution = resolveServiceType({
      jobberClientTags: source.clientTags,
      jobberLineItemNames: source.lineItemNames,
      ghlContactTags: contactTags,
    });
    row.category = service.category;
    row.categorySource = service.source;
    row.categoryEvidence = JSON.stringify(service.evidence);
    // Reported either way. Only the non-email path treats it as a requirement.
    if (!day15EmailPath && !serviceTypeIsConfirmed(service)) {
      holds.push(`service_type_${service.source}: ${service.detail}`);
      row.decision = "held";
      continue; // without a confirmed category there is no ladder to consult
    }

    // On the Day 15 email path the only milestone is day 15, which is identical
    // in both ladders, so it is built here rather than chosen from one.
    const milestones = day15EmailPath
      ? [{ dayPastDue: DAY15, audience: "homeowner" as const,
           requiredFacts: ["three_percent_fee_applied" as const],
           scheduledOn: addInvoiceCalendarDays(clock.dueOn, DAY15)!,
           timing: (addInvoiceCalendarDays(clock.dueOn, DAY15)! < clock.today ? "past_reconcile"
             : addInvoiceCalendarDays(clock.dueOn, DAY15)! === clock.today ? "today" : "future") as
             "past_reconcile" | "today" | "future" }]
      : invoiceReminderMilestones(service.category!, source.issuedDate, source.dueDate, now);
    if (!milestones) { holds.push("milestones_unavailable"); continue; }
    let today = milestones.find(step => step.timing === "today");
    // No milestone today, but the money is late. Chase it anyway when the
    // caller asked for that. The step is synthesized from the ladder's own
    // audience and required facts so nothing downstream has to special-case it,
    // and it is stamped with the catch-up day so the send ledger can tell a
    // catch-up apart from a real day 10/15/21.
    if (!today && input.pastDueCatchUp === true && clock.daysPastDue >= 1 && milestones.length > 0) {
      today = {
        dayPastDue: PAST_DUE_CATCH_UP_DAY,
        // Always the customer, never an internal step. The furthest milestone a
        // long-overdue invoice has passed is often an internal one (day 21, day
        // 35), and inheriting that would address a chase to nobody.
        audience: "homeowner",
        // Deliberately empty. A catch-up states that money is owed and overdue,
        // which Jobber proves. It must not inherit day 15's
        // "three_percent_fee_applied" or day 25's late-fee wording, because the
        // fee is in fact applied to only a small minority of these invoices.
        requiredFacts: [],
        scheduledOn: clock.today,
        timing: "today",
      };
      row.pastDueCatchUp = true;
    }
    if (!today) {
      // Explicitly not a hold and explicitly not a catch-up. A milestone that
      // already passed is reconciled by a person; it is never replayed here.
      row.decision = "not_due";
      const next = milestones.find(step => step.timing === "future");
      const missed = milestones.filter(step => step.timing === "past_reconcile");
      if (next) { row.milestoneDay = next.dayPastDue; row.audience = next.audience; }
      holds.push(next ? `not_due_today: next is day ${next.dayPastDue} on ${next.scheduledOn}`
        : "ladder_complete_no_further_milestones");
      if (missed.length) holds.push(`past_milestones_for_human_reconciliation: ${missed.map(step => step.dayPastDue).join(",")} (never replayed)`);
      continue;
    }

    row.milestoneDay = today.dayPastDue;
    row.audience = today.audience;

    // Re-read from Jobber at decision time, on the email path only.
    if (day15EmailPath) {
      const window = day15EmailIssueWindow(source.issuedDate);
      if (window !== "in_programme") holds.push(`issue_window_${window}`);
      const linked = readers.linkedJobText ? await readers.linkedJobText(candidate) : null;
      if (!linked) {
        holds.push("linked_job_unreadable: cannot apply the warranty rule");
      } else {
        const rework = classifyLinkedJobRework(linked);
        row.reworkVerdict = rework.verdict;
        row.reworkReason = rework.reason;
        if (rework.verdict !== "clear") holds.push(`job_notes_${rework.verdict}: ${rework.reason}`);
        // The invoice the notes belong to must be the invoice being decided.
        if (linked.invoiceId !== candidate.jobberInvoiceId) holds.push("linked_job_invoice_mismatch");
      }
    }

    // Interlock with the hourly sender. Unconditional: not a flag, not a
    // window, not dependent on either send path being enabled.
    if (today.dayPastDue === DAY10_OWNED_BY_HOURLY_SENDER) {
      holds.push(`day_${DAY10_OWNED_BY_HOURLY_SENDER}_owned_by_hourly_sender: this runner never sends it`);
    }

    // The 09:00 window already closed today. The milestone is skipped
    // outright. It is not pending exclusions or anything else, and a
    // later review run must never turn it back into a send.
    if (arizonaWindowPassed(now)) {
      holds.push(`window_passed_today: day ${today.dayPastDue} was scheduled for ` +
        `${today.scheduledOn} 09:00 Phoenix and did not send; skipped, never replayed`);
      const upcoming = milestones.find(step => step.timing === "future");
      if (upcoming) holds.push(`next_milestone: day ${upcoming.dayPastDue} on ${upcoming.scheduledOn}`);
      row.decision = "window_passed";
      continue;
    }

    // ----- prior-send suppression -------------------------------------------
    // Keyed on the exact triple (this invoice, today's milestone day, channel).
    // A reminder for a DIFFERENT invoice suppresses nothing. Anything the
    // history cannot state with certainty holds the whole row.
    const declared = input.milestoneChannels?.({ dayPastDue: today.dayPastDue, audience: today.audience }) ?? null;
    const channels = Array.isArray(declared)
      ? [...new Set(declared.filter((value): value is SendChannel => value === "email" || value === "sms"))]
      : [];
    if (channels.length === 0) {
      holds.push("milestone_channels_undeclared: no channel policy supplied for this milestone");
    }

    const history = readers.sendHistory
      ? await readers.sendHistory(candidate,
          { issuedDate: source.issuedDate, dueDate: source.dueDate, contactId: soleContactId })
      : null;
    if (!history) {
      holds.push("send_history_unavailable: cannot prove this milestone was not already sent");
    } else {
      if (!history.complete) {
        holds.push(`send_history_incomplete: ${history.incompleteReason || "history could not be read in full"}`);
      }
      // A PAST GOHIGHLEVEL MESSAGE ONLY INFORMS THIS DECISION IF IT CAN BE TIED
      // TO BOTH THIS INVOICE AND A RUNG.
      //
      // It used to work the other way round: anything that could not be tied
      // held the reminder, on the reasoning that an untieable message MIGHT be
      // this rung. In practice that reasoning silenced real reminders on real
      // debts for years-old history nobody could resolve. The clearest case,
      // measured 2026-11-30: a July 8 text to one customer reading "Our
      // apologies, please disregard the message. You are current on your
      // invoices" — a human retraction, four months before the invoice in
      // question even existed — permanently blocked every rung for that
      // customer, because it names no invoice and no day and so can never
      // become tieable. It was the single largest hold reason in the system.
      //
      // Removed on the owner's instruction (2026-11-30). An untieable message
      // is now treated as what it is: no evidence either way. It neither sends
      // nor blocks.
      //
      // THIS DOES NOT WEAKEN DUPLICATE PROTECTION. What stops a rung going out
      // twice is our own send ledger, whose unique key is
      // (account, invoice, dayPastDue, audience, channel) — a second row for
      // the same rung cannot exist, whatever GoHighLevel's history looks like.
      // A GoHighLevel message that IS tieable still suppresses its channel
      // below, so a send we can actually see is still honoured.
      const tieable = history.sends.filter(
        (send): send is PriorSend & { channel: SendChannel; milestoneDay: number } =>
          send.attribution === "exact" && send.channel !== null && send.milestoneDay !== null);
      const untieable = history.sends.length - tieable.length;
      if (untieable > 0) {
        // Reported, never silent: the audit should be able to see how much
        // history was set aside, without it changing the outcome.
        notes.push(`prior_sends_not_tieable: #${candidate.invoiceNumber ?? "?"} `
          + `${untieable} past message(s) could not be tied to this invoice and a rung, `
          + `so they neither sent nor blocked`);
      }
      for (const send of tieable) {
        if (!send.confirmed) {
          holds.push(`uncertain_send_attempt: ${send.messageId} may or may not have gone out`);
        }
      }
      const channelBlind = Array.isArray(input.channelBlindMilestones) &&
        input.channelBlindMilestones.includes(today.dayPastDue);
      const suppressing = new Map<SendChannel, string>();
      let blockedBy: { messageId: string; channel: SendChannel } | null = null;
      for (const send of tieable) {
        if (!send.confirmed) continue;
        if (send.milestoneDay !== today.dayPastDue) continue;
        if (!suppressing.has(send.channel)) suppressing.set(send.channel, send.messageId);
        if (channelBlind && !blockedBy) blockedBy = { messageId: send.messageId, channel: send.channel };
      }
      // One ledger event for this milestone: any confirmed channel closes it.
      if (blockedBy) {
        for (const channel of channels) {
          if (!suppressing.has(channel)) suppressing.set(channel, blockedBy.messageId);
        }
        holds.push(`milestone_already_sent_on_another_channel: day ${today.dayPastDue} ` +
          `${blockedBy.channel} as ${blockedBy.messageId} occupies the single ledger event`);
      }
      row.channels = channels.map(channel => suppressing.has(channel)
        ? { channel, decision: "suppressed" as const,
            reason: `already_sent_by_ghl: day ${today.dayPastDue} ${channel} as ${suppressing.get(channel)}` }
        : { channel, decision: "eligible" as const, reason: null });
      if (channels.length > 0 && row.channels.every(entry => entry.decision === "suppressed")) {
        holds.push(`already_sent_all_channels: day ${today.dayPastDue} ` +
          `(${row.channels.map(entry => `${entry.channel}=${suppressing.get(entry.channel)}`).join(", ")})`);
      }
    }
    // ------------------------------------------------------------------------

    // Day 15 and beyond assert a fee or policy. Those need invoice-bound
    // evidence and approved copy, neither of which this runner has — except for
    // the one fact the send path itself waives for fee-free day-15 copy.
    const waived = input.feeClaimFreeDay15 === true && today.dayPastDue === 15 &&
      today.audience === "homeowner" ? "three_percent_fee_applied" : null;
    const unprovenFacts = today.requiredFacts.filter(fact => fact !== waived);
    if (unprovenFacts.length) {
      holds.push(`milestone_requires_unverified_facts: ${unprovenFacts.join(",")}`);
    }
    if (!exclusionsVerified) holds.push("exclusions_unverified");

    row.decision = holds.length ? "held" : "eligible";
  }

  return { mode: "evaluate", state: "completed", phoenixDate: parts?.date ?? null,
    exclusionsVerified, sendsAttempted: 0, rows, notes };
}

export function summarizeReminderEvaluation(plan: ReminderEvaluationPlan) {
  const count = (decision: ReminderDecision) => plan.rows.filter(row => row.decision === decision).length;
  return {
    state: plan.state, phoenixDate: plan.phoenixDate, candidates: plan.rows.length,
    eligible: count("eligible"), held: count("held"), notDue: count("not_due"),
    noLongerOwes: count("no_longer_owes"), windowPassed: count("window_passed"),
    channelsSuppressed: plan.rows.reduce((total, row) =>
      total + row.channels.filter(entry => entry.decision === "suppressed").length, 0),
    exclusionsVerified: plan.exclusionsVerified,
    sendsAttempted: plan.sendsAttempted,
  };
}
