/**
 * THE OVERDUE LADDER, AGAINST LIVE DATA. A dry run by default. Sends nothing
 * unless told to, twice, in two different ways.
 *
 *   npx tsx scripts/ladder-send.ts                  dry run: who would be messaged
 *   npx tsx scripts/ladder-send.ts --ignore-window  the same, outside 09:00 Phoenix
 *   FLEXX_LADDER_SEND_MODE=send npx tsx scripts/ladder-send.ts --send   actually send
 *
 * BOTH THE FLAG AND THE VARIABLE ARE REQUIRED, and neither alone does anything.
 * A flag on its own is a typo away from a send; a variable on its own would
 * make every scheduled dry run a live one the first time somebody set it. So
 * the two are independent and the run reports which of them is missing.
 *
 * WHAT A DRY RUN PRINTS: every customer the ladder would message today, with
 * the invoice number, the amount, how many days late it is, which channels
 * would be attempted, and the reason for every channel and customer that is
 * held. It prints no phone number, no email address, no contact id and no
 * message text - destinations are resolved in memory, used, and dropped.
 *
 * WHAT IT READS, AND WHY EACH READ IS LIVE.
 *   Jobber invoices   the local mirror, for the candidate set only
 *   GHL contacts      LIVE exact match, so a duplicate created since the last
 *                     sync holds the customer rather than reaching a guess
 *   GHL consent       LIVE per contact and channel, immediately before a send
 *   Jobber balances   LIVE again at send time, inside the dispatcher
 *
 * IT NEVER REFRESHES THE JOBBER TOKEN. It reads the stored access token and
 * stops if that token is close to expiry, because `getValidAccessToken()`
 * WRITES a refreshed token and a reminder run has no business doing that. The
 * hourly sync owns the refresh.
 */
import { prisma } from "../lib/prisma";
import { findExactContactMatches } from "../lib/ghl";
import { COLLECTIONS_SINCE } from "../lib/lateInvoices";
import { invoiceCalendarDate } from "../lib/invoice-reminder-clock";
import {
  evaluateReminders, summarizeReminderEvaluation, withinArizonaWindow, phoenixParts,
  type SendChannel,
} from "../lib/reminder-evaluation";
import { createReminderEvaluationReaders } from "../lib/reminder-evaluation-readers";
import { planDailyReminders } from "../lib/reminder-daily-plan";
import { planLadderDay, type LadderStepInput } from "../lib/notification-ladder-plan";
import {
  ladderCustomerChannels, ladderDelivery, ladderEmailSenderReview, ladderSenderReview,
  ladderSmsReceiptSuffixPolicy, LADDER_EMAIL_SENDER, LADDER_SMS_SENDER,
} from "../lib/notification-ladder-sender-policy";
import { ladderHoldListFromEnv, ladderIdentityHold, LADDER_HOLD_LIST_VARIABLE } from "../lib/ladder-send-holds";
import { planLadderSend, LADDER_ISSUE_CUTOFF, type LadderSendDecision } from "../lib/ladder-send-plan";
import {
  runLadderSends, ladderSendReadiness, LADDER_SEND_MODE, LADDER_SEND_MODE_VARIABLE,
  type LadderSendCandidate, type LadderSendDependencies,
} from "../lib/ladder-send-runner";
import { createLadderTransport, LADDER_TRANSPORT_MODE } from "../lib/ladder-transport";
import { createPrismaNotificationLedger } from "../lib/notification-ledger";
import { GHL_NOTIFICATION_CONTRACT, parseGhlRecipient } from "../lib/notification-ghl-contract";
import { isOwing } from "../lib/invoice-settlement";
import { ladderInternalCompanion } from "../lib/invoice-reminder-clock";
import { internalTaskDay, type InternalTaskRequest } from "../lib/notification-internal-task";
import { bootstrapInternalTaskRuntime } from "../lib/notification-internal-task-runtime";

/**
 * THE DAY 15 OFFICE TASK.
 *
 * The printed maintenance protocol pairs the day 15 customer text and email with
 * "OFFICE ADMIN WILL RECEIVE A TEXT AND EMAIL TO ADD LATE FEE". Nothing ever did
 * it, which is why 94 invoices crossed day 15 without gaining a 3% charge and
 * why the day 15 wording has to warn a fee "may apply" rather than state one.
 *
 * OFF UNLESS THIS SAYS "live". Absent or anything else, the run reports what it
 * WOULD have raised and contacts nobody. A task lands in a real colleague's list
 * and carries no idempotency key, so it is not something a deploy should switch
 * on by itself.
 */
const INTERNAL_TASK_MODE_VARIABLE = "FLEXX_LADDER_INTERNAL_TASK_MODE" as const;

/** Angie's GoHighLevel user id is an account identifier, so it is never in git. */
function internalAssignee() {
  const userId = process.env.FLEXX_LADDER_INTERNAL_ASSIGNEE_ID;
  const name = process.env.FLEXX_LADDER_INTERNAL_ASSIGNEE_NAME;
  const approvalRef = process.env.FLEXX_LADDER_INTERNAL_ASSIGNEE_APPROVAL_REF;
  return userId?.trim() && name?.trim() && approvalRef?.trim()
    ? { userId: userId.trim(), displayName: name.trim(), approvalRef: approvalRef.trim() }
    : null;
}

const TAG = "[ladder-send]";
const ACCOUNT_ID = "flexx";
const WANTS_SEND = process.argv.includes("--send");
const IGNORE_WINDOW = process.argv.includes("--ignore-window");
const money = (minor: number) => `$${(minor / 100).toFixed(2)}`;

const MILESTONE_CHANNELS = (step: { dayPastDue: number; audience: string }): readonly SendChannel[] =>
  step.audience === "internal" ? ["email", "sms"] : [...ladderCustomerChannels(step.dayPastDue)];

function configuredExclusions(): string[] | null {
  const raw = process.env.FLEXX_REMINDER_VERIFIED_EXCLUSIONS;
  if (typeof raw !== "string" || !raw.trim()) return null;
  return raw.split(",").map(value => value.trim()).filter(Boolean);
}

async function main(): Promise<void> {
  const now = new Date();
  const today = invoiceCalendarDate(now);
  if (!today) throw new Error("could not resolve the Phoenix calendar date");
  const parts = phoenixParts(now);

  const readiness = ladderSendReadiness();
  console.log(`${TAG} phoenix=${today} ${String(parts?.hour).padStart(2, "0")}:${String(parts?.minute).padStart(2, "0")}`
    + ` inWindow=${withinArizonaWindow(now)} ignoreWindow=${IGNORE_WINDOW}`);
  console.log(`${TAG} issue cutoff: on or after ${LADDER_ISSUE_CUTOFF}`);
  console.log(`${TAG} sms sender ${LADDER_SMS_SENDER.number} (${LADDER_SMS_SENDER.approvalRef})`);
  console.log(`${TAG} email sender ${LADDER_EMAIL_SENDER.address}`
    + ` (sending domain verified: ${LADDER_EMAIL_SENDER.sendingDomainVerified})`);
  for (const note of readiness.notes) console.log(`${TAG} note: ${note}`);
  console.log(`${TAG} --send passed: ${WANTS_SEND}; ${LADDER_SEND_MODE_VARIABLE}`
    + `=${process.env[LADDER_SEND_MODE_VARIABLE] ?? "unset"}`);

  // The hold list, fail-closed. Reported as a count so no name reaches a log.
  const holdList = ladderHoldListFromEnv();
  console.log(`${TAG} ${LADDER_HOLD_LIST_VARIABLE}: `
    + (holdList ? `${holdList.length} reviewed hold(s)` : "NOT CONFIGURED - every customer holds"));

  const auth = await prisma.jobberAuth.findFirst({ orderBy: { createdAt: "desc" } });
  if (!auth) throw new Error("no Jobber authentication on record");
  const headroomMinutes = Math.round((auth.expiresAt.getTime() - now.getTime()) / 60_000);
  console.log(`${TAG} jobber token headroom = ${headroomMinutes} min`);
  if (headroomMinutes < 2) {
    console.log(`${TAG} HELD: the Jobber token is at or past expiry. The hourly sync refreshes it; `
      + `re-run after that. This script will not refresh it, because refreshing WRITES.`);
    return;
  }

  const jobberQuery = async <T>(query: string, variables: Record<string, unknown>): Promise<T | null> => {
    try {
      const response = await fetch("https://api.getjobber.com/api/graphql", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${auth.accessToken}`,
          "X-JOBBER-GRAPHQL-VERSION": "2025-04-16",
        },
        body: JSON.stringify({ query, variables }),
      });
      const parsed = await response.json() as { data?: T; errors?: unknown };
      if (parsed.errors) return null;
      return parsed.data ?? null;
    } catch { return null; }
  };

  // ---- the candidate set: open, owing, issued inside the cutoff ------------
  const cached = await prisma.invoiceRecord.findMany({
    where: {
      invoiceStatus: { in: ["awaiting_payment", "past_due"] },
      amountDue: { gt: 0 },
      issuedAt: { gte: COLLECTIONS_SINCE },
    },
    select: {
      jobberInvoiceId: true, invoiceNumber: true, clientName: true,
      amountDue: true, dueAt: true, issuedAt: true,
      customer: { select: { jobberClientId: true, email: true, phone: true } },
    },
  });
  const candidates = cached.map(row => ({
    jobberInvoiceId: row.jobberInvoiceId,
    invoiceNumber: row.invoiceNumber,
    clientName: row.clientName,
    jobberClientId: row.customer?.jobberClientId ?? null,
    email: row.customer?.email ?? null,
    phone: row.customer?.phone ?? null,
  }));
  console.log(`${TAG} candidates: ${candidates.length}`);

  // ---- how many Jobber customers share each email and each phone ----------
  // Counted over EVERY customer, not just these, because a shared identifier is
  // shared whether or not the other owner happens to owe money today.
  const customers = await prisma.customer.findMany({ select: { jobberClientId: true, email: true, phone: true } });
  const lastTen = (value: string | null | undefined) => (value ?? "").replace(/\D/g, "").slice(-10);
  const byEmail = new Map<string, Set<string>>();
  const byPhone = new Map<string, Set<string>>();
  for (const customer of customers) {
    const email = (customer.email ?? "").trim().toLowerCase();
    if (email) byEmail.set(email, (byEmail.get(email) ?? new Set()).add(customer.jobberClientId));
    const phone = lastTen(customer.phone);
    if (phone.length === 10) byPhone.set(phone, (byPhone.get(phone) ?? new Set()).add(customer.jobberClientId));
  }
  const sharedEmail = (value: string | null) => {
    const key = (value ?? "").trim().toLowerCase();
    return key ? (byEmail.get(key)?.size ?? 0) : 0;
  };
  const sharedPhone = (value: string | null) => {
    const key = lastTen(value);
    return key.length === 10 ? (byPhone.get(key)?.size ?? 0) : 0;
  };

  // ---- who is genuinely due a rung today ----------------------------------
  const destinations = new Map<string, { contactId: string }>();
  const evaluation = await evaluateReminders({
    candidates,
    readers: createReminderEvaluationReaders(),
    now,
    verifiedExclusions: configuredExclusions(),
    ignoreWindow: IGNORE_WINDOW,
    milestoneChannels: MILESTONE_CHANNELS,
    onDestinationResolved: detail => destinations.set(detail.jobberInvoiceId, { contactId: detail.contactId }),
  });
  console.log(`${TAG} evaluation ${JSON.stringify(summarizeReminderEvaluation(evaluation))}`);
  for (const note of evaluation.notes) console.log(`${TAG} note: ${note}`);

  // ---- one pair per customer per day, chosen by the module that owns it ----
  const daily = planDailyReminders({
    rows: evaluation.rows,
    candidates: candidates.map(c => ({
      jobberInvoiceId: c.jobberInvoiceId, jobberClientId: c.jobberClientId,
      clientName: c.clientName, invoiceNumber: c.invoiceNumber,
    })),
    phoenixDate: today,
  });
  const carriesTodaysPair = new Set<string>();
  for (const customer of daily.customers) {
    for (const pick of customer.picks) carriesTodaysPair.add(pick.jobberInvoiceId);
  }
  console.log(`${TAG} daily cap: ${daily.customersWithASend} customer(s) with a send, `
    + `${daily.droppedToCap} row(s) dropped to the cap`);

  // ---- the ladder's own decision for each eligible rung -------------------
  // Day 15 no longer waits on a written-policy citation: it sends like every
  // other rung, and its words are chosen by what Jobber shows on the invoice.

  // Read once, used both for the planner's internal rungs and for the day 15
  // office task below. Absent, every internal step simply holds.
  const assignee = internalAssignee();
  console.log(`${TAG} internal assignee: ${assignee ? "configured" : "ABSENT (no office task can be raised)"}`);

  const steps: LadderStepInput[] = [];
  const stepRows: typeof cached = [];
  const skipped: string[] = [];
  for (const row of evaluation.rows) {
    if (row.decision !== "eligible") continue;
    const category = row.category === "maintenance" || row.category === "irrigation" ? row.category : null;
    if (row.milestoneDay == null || !category) {
      skipped.push(`#${row.invoiceNumber ?? "?"} eligible but no milestone or usable category`);
      continue;
    }
    if (row.audience === "internal") continue;
    if (!carriesTodaysPair.has(row.jobberInvoiceId)) {
      skipped.push(`#${row.invoiceNumber ?? "?"} another invoice carries this customer's pair today`);
      continue;
    }
    if (ladderDelivery(row.milestoneDay) !== "customer_message") {
      skipped.push(`#${row.invoiceNumber ?? "?"} day ${row.milestoneDay} is not a customer-message rung`);
      continue;
    }
    const cachedRow = cached.find(item => item.jobberInvoiceId === row.jobberInvoiceId);
    if (!cachedRow) { skipped.push(`#${row.invoiceNumber ?? "?"} candidate row vanished`); continue; }
    steps.push({
      dayPastDue: row.milestoneDay, category, scheduledOn: today, today,
      invoiceId: row.jobberInvoiceId, invoiceNumber: row.invoiceNumber ?? "",
      balanceMinor: row.balanceCents ?? -1, currency: "USD",
      invoiceIssuedOn: row.sourceIssuedDate,
      jobberClientId: cachedRow.customer?.jobberClientId ?? "",
      homeownerContactId: destinations.get(row.jobberInvoiceId)?.contactId ?? null,
      assignee: assignee, holds: [], alreadySent: false,
      suspensionEvidence: null,
    });
    stepRows.push(cachedRow);
  }

  const plan = planLadderDay(steps, today);
  console.log(`${TAG} ladder plan ${JSON.stringify(plan.summary)}`);

  // Which wording each planned rung would actually use. The owner's asserted
  // texts (2026-11-29) only send with evidence behind them, so this says per
  // rung whether the assertion is live or the approved warning is standing in,
  // and why. It prints no body - only which of the two pinned texts it is.
  const wording = new Map<string, number>();
  for (const action of plan.actions) {
    if (action.kind !== "send_message") continue;
    const key = action.assertedCopy
      ? `day ${action.dayPastDue}: the owner's asserted wording`
      : `day ${action.dayPastDue}: approved warning instead (${action.assertedCopyHeldReason})`;
    wording.set(key, (wording.get(key) ?? 0) + 1);
  }
  if (wording.size) {
    console.log(`${TAG} ===== which wording each rung would send =====`);
    for (const [key, count] of [...wording].sort()) {
      console.log(`${TAG}   ${String(count).padStart(3)} x  ${key}`);
    }
  }

  // ---- turn each planned message into a send decision --------------------
  const locationId = process.env.GHL_LOCATION_ID?.trim();
  const credential = process.env.GHL_API_KEY?.trim();
  const sendCandidates: LadderSendCandidate[] = [];

  for (let index = 0; index < plan.actions.length; index += 1) {
    const action = plan.actions[index];
    const step = steps[index];
    const row = stepRows[index];
    const report = {
      clientName: (row.clientName ?? "").replace(/\s+/g, " ").trim() || null,
      invoiceNumber: step.invoiceNumber,
      balanceMinor: Math.round(Number(row.amountDue) * 100),
      dayPastDue: step.dayPastDue,
      dueOn: invoiceCalendarDate(row.dueAt),
    };
    const held = (...reasons: string[]): LadderSendDecision => Object.freeze({
      state: "hold" as const, action: null, sends: Object.freeze([]),
      reasons: Object.freeze([...new Set(reasons)].sort()), heldChannels: Object.freeze([]),
    });

    if (action.kind !== "send_message") {
      const reasons = action.kind === "hold" ? action.reasons
        : action.kind === "not_due" ? [`not_due_${action.reason}`] : [`ladder_action_${action.kind}`];
      sendCandidates.push({ decision: held(...reasons), report });
      continue;
    }

    // Live, so a duplicate created since the last sync holds this customer.
    const contacts = await findExactContactMatches({
      email: row.customer?.email ?? null, phone: row.customer?.phone ?? null,
    }).catch(() => null);
    const only = contacts && contacts.length === 1 ? contacts[0] as unknown as Record<string, unknown> : null;
    const dnd = only?.dnd === true;
    const dndSettings = (only?.dndSettings ?? {}) as Record<string, { status?: string } | undefined>;
    // A BLANK setting is permission; only an explicit hold blocks.
    const optedOut = (channel: "SMS" | "Email") => {
      const status = dndSettings?.[channel]?.status;
      return dnd || Boolean(status && status !== "inactive");
    };

    const identity = ladderIdentityHold({
      jobberClientId: row.customer?.jobberClientId ?? null,
      clientName: report.clientName,
      exactContactMatches: contacts ? contacts.length : -1,
      contactId: (only?.id as string | undefined) ?? null,
      jobberCustomersSharingEmail: sharedEmail(row.customer?.email ?? null),
      jobberCustomersSharingPhone: sharedPhone(row.customer?.phone ?? null),
    }, holdList);

    sendCandidates.push({
      decision: planLadderSend({
        planned: { contactId: action.contactId, body: action.body, email: action.email, channels: action.channels },
        recipient: {
          accountId: ACCOUNT_ID,
          jobberClientId: row.customer?.jobberClientId ?? "",
          clientName: report.clientName,
          contactId: (only?.id as string | undefined) ?? null,
          // The addresses GoHighLevel itself holds for this contact, which are
          // the only ones the send contract will accept as a destination.
          ghlPhone: (only?.phone as string | undefined) ?? null,
          ghlEmail: (only?.email as string | undefined) ?? null,
          smsOptedOut: optedOut("SMS"),
          emailOptedOut: optedOut("Email"),
        },
        invoice: {
          invoiceId: step.invoiceId, invoiceNumber: step.invoiceNumber,
          balanceMinor: report.balanceMinor,
          issuedOn: step.invoiceIssuedOn, dueOn: report.dueOn, dayPastDue: step.dayPastDue,
        },
        identity, sendOn: today,
      }),
      report,
    });
  }

  // ---- send, only when both switches agree -------------------------------
  let dependencies: LadderSendDependencies | undefined;
  const mode = WANTS_SEND && process.env[LADDER_SEND_MODE_VARIABLE] === LADDER_SEND_MODE
    ? LADDER_SEND_MODE : "plan";
  if (mode === LADDER_SEND_MODE) {
    if (!locationId || !credential) throw new Error("GHL_LOCATION_ID and GHL_API_KEY are required to send");
    const transport = createLadderTransport({
      mode: LADDER_TRANSPORT_MODE,
      fetch: fetch as never, credential, accountId: ACCOUNT_ID, locationId,
      scopes: [GHL_NOTIFICATION_CONTRACT.writeScope], now: () => new Date(),
    });
    const ledger = createPrismaNotificationLedger(prisma as never);
    dependencies = {
      io: {
        ledger,
        // The last live look, immediately before anything irreversible.
        confirmStillDue: async (invoiceId: string) => {
          const data = await jobberQuery<{ invoice?: {
            invoiceStatus?: string | null; dueDate?: string | null;
            amounts?: { total?: number | null; invoiceBalance?: number | null } | null;
          } }>(
            "query($id:EncodedId!){ invoice(id:$id){ invoiceStatus dueDate amounts { total invoiceBalance } } }",
            { id: invoiceId });
          const live = data?.invoice;
          const balanceMinor = typeof live?.amounts?.invoiceBalance === "number"
            ? Math.round(live.amounts.invoiceBalance * 100) : null;
          const totalMinor = typeof live?.amounts?.total === "number"
            ? Math.round(live.amounts.total * 100) : null;
          const status = typeof live?.invoiceStatus === "string" ? live.invoiceStatus.toLowerCase() : null;
          const dueOn = invoiceCalendarDate(live?.dueDate ?? null);
          const dayPastDue = dueOn
            ? Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${dueOn}T00:00:00Z`)) / 86_400_000)
            : null;
          return {
            stillOpen: isOwing(status, totalMinor, balanceMinor),
            balanceMinor, totalMinor, dayPastDue, invoiceStatus: status,
          };
        },
        attemptSend: transport.attemptSend,
      },
      readRecipient: async (contactId: string, channel: "sms" | "email") => {
        const response = await fetch(`${GHL_NOTIFICATION_CONTRACT.baseUrl}/contacts/${encodeURIComponent(contactId)}`, {
          headers: {
            Authorization: `Bearer ${credential}`, Version: GHL_NOTIFICATION_CONTRACT.version,
            Accept: "application/json",
          },
          redirect: "error",
        });
        const body = await response.json() as { contact?: { phone?: string; email?: string } };
        const destination = channel === "sms" ? body?.contact?.phone : body?.contact?.email;
        return parseGhlRecipient({
          version: GHL_NOTIFICATION_CONTRACT.version, body,
          expected: {
            accountId: ACCOUNT_ID, locationId, contactId, channel,
            destination: destination ?? "",
          },
        });
      },
      senders: {
        accountId: ACCOUNT_ID, locationId,
        sms: {
          senderReview: ladderSenderReview(ACCOUNT_ID, locationId),
          review: Object.freeze({
            mode: "reviewed-construction-only" as const, version: GHL_NOTIFICATION_CONTRACT.version,
            accountId: ACCOUNT_ID, locationId, channel: "sms" as const,
            proposedStatus: "pending" as const, evidenceRef: LADDER_SMS_SENDER.approvalRef,
          }),
          smsReceiptSuffixPolicy: ladderSmsReceiptSuffixPolicy(ACCOUNT_ID, locationId),
        },
        email: {
          senderReview: ladderEmailSenderReview(ACCOUNT_ID, locationId),
          review: Object.freeze({
            mode: "reviewed-construction-only" as const, version: GHL_NOTIFICATION_CONTRACT.version,
            accountId: ACCOUNT_ID, locationId, channel: "email" as const,
            proposedStatus: "pending" as const, evidenceRef: LADDER_EMAIL_SENDER.approvalRef,
          }),
        },
      },
    };
  }

  const report = await runLadderSends({ candidates: sendCandidates, sendDate: today, mode, dependencies });

  // ---- the report ---------------------------------------------------------
  console.log(`\n${TAG} ===== every customer the ladder would message today =====`);
  const wouldSend = report.rows.filter(row => row.channels.length > 0);
  if (!wouldSend.length) console.log(`${TAG} (nobody)`);
  for (const row of wouldSend) {
    console.log(`${TAG} ${row.clientName ?? "(unnamed)"} - #${row.invoiceNumber} `
      + `${money(row.balanceMinor)} - ${row.dayPastDue} days late (due ${row.dueOn ?? "?"}) `
      + `-> ${row.channels.join(" + ")}`);
    for (const held of row.heldChannels) console.log(`${TAG}     ${held.channel} HELD: ${held.reason}`);
    for (const outcome of row.outcomes) {
      console.log(`${TAG}     ${outcome.channel ?? "?"}: ${outcome.state}`
        + ("reasons" in outcome && outcome.reasons.length ? ` [${outcome.reasons.join("; ")}]` : "")
        + ("providerMessageId" in outcome ? " accepted" : ""));
    }
  }

  const heldRows = report.rows.filter(row => row.channels.length === 0);
  if (heldRows.length) {
    console.log(`\n${TAG} ===== held, with the reason =====`);
    for (const row of heldRows) {
      console.log(`${TAG} ${row.clientName ?? "(unnamed)"} - #${row.invoiceNumber} `
        + `${money(row.balanceMinor)} - ${row.dayPastDue} days late: `
        + `${row.holdReasons.join("; ") || row.heldChannels.map(h => `${h.channel}:${h.reason}`).join("; ")}`);
    }
  }

  for (const line of skipped) console.log(`${TAG} skipped  ${line}`);
  console.log(`\n${TAG} ${JSON.stringify(report.summary)}`);
  console.log(`${TAG} state=${report.state} reasons=[${report.reasons.join("; ")}]`);
  if (report.state !== "sent") {
    console.log(`${TAG} NOTHING WAS SENT. Still missing: ${readiness.missing.join(" | ")}`
      + `${WANTS_SEND ? "" : " | the --send flag"}`);
  }
  console.log(`${TAG} texts attempted: ${report.summary.sent + report.summary.incomplete} `
    + `(sent=${report.summary.sent} incomplete=${report.summary.incomplete} `
    + `refused=${report.summary.refused} not attempted=${report.summary.notAttempted})`);

  // ---- day 15: ask the office to add the 3% fee ----------------------------
  // Only for a rung whose customer message ACTUALLY went out. The message is
  // deduplicated by the ledger, so tying the task to it means one task per
  // invoice per day 15 even if this run is repeated. A task has no idempotency
  // key, so that tie is the whole protection: do not loosen it to "planned".
  const taskMode = process.env[INTERNAL_TASK_MODE_VARIABLE];
  const sentNumbers = new Set(report.rows
    .filter(row => row.outcomes.some(outcome => outcome.state === "sent"))
    .map(row => row.invoiceNumber));
  const officeTasks = steps
    .filter(step => sentNumbers.has(step.invoiceNumber)
      && ladderInternalCompanion(step.category, step.dayPastDue) !== null);

  if (officeTasks.length || taskMode === "live") {
    console.log(`\n${TAG} ===== day 15: add the 3% late fee (office) =====`);
  }
  if (!officeTasks.length) {
    if (taskMode === "live") console.log(`${TAG} nothing reached day 15 with a delivered message today`);
  } else if (!assignee) {
    for (const step of officeTasks) {
      console.log(`${TAG} #${step.invoiceNumber} WOULD ask the office to add the fee - HELD: no assignee configured`);
    }
    console.log(`${TAG} set FLEXX_LADDER_INTERNAL_ASSIGNEE_ID / _NAME / _APPROVAL_REF to enable`);
  } else if (taskMode !== "live") {
    for (const step of officeTasks) {
      console.log(`${TAG} #${step.invoiceNumber} WOULD ask ${assignee.displayName} to add the 3% fee `
        + `(report only; set ${INTERNAL_TASK_MODE_VARIABLE}=live to actually raise it)`);
    }
  } else {
    const locationId = process.env.GHL_LOCATION_ID ?? "";
    let runtime;
    try {
      runtime = bootstrapInternalTaskRuntime({
        locationId, action: "one-attempt", service: "recurring-cron",
        expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      });
    } catch (err: any) {
      console.log(`${TAG} office tasks HELD: runtime refused to start (${err?.message ?? err})`);
      runtime = null;
    }
    for (const step of officeTasks) {
      if (!runtime) break;
      const contactId = step.homeownerContactId;
      if (!contactId) {
        console.log(`${TAG} #${step.invoiceNumber} HELD: no contact to hang the task on`);
        continue;
      }
      if (internalTaskDay("day15-late-fee") !== step.dayPastDue) {
        console.log(`${TAG} #${step.invoiceNumber} HELD: companion day mismatch`);
        continue;
      }
      const request: InternalTaskRequest = {
        kind: "day15-late-fee", assignee, contactId,
        invoiceNumber: step.invoiceNumber, invoiceId: step.invoiceId,
        dueOn: step.scheduledOn, balanceMinor: step.balanceMinor, currency: step.currency,
      };
      let outcome;
      try {
        outcome = await runtime.create(request);
      } catch (err: any) {
        console.log(`${TAG} #${step.invoiceNumber} office task FAILED: ${err?.message ?? err} - NOT retried`);
        continue;
      }
      console.log(`${TAG} #${step.invoiceNumber} office task ${outcome.state}`
        + (outcome.taskId ? ` id=${outcome.taskId}` : "")
        + (outcome.reasons.length ? ` [${outcome.reasons.join("; ")}]` : ""));
      if (outcome.state === "attempted_unconfirmed") {
        console.log(`${TAG}   ^ a POST went out and could not be confirmed. A PERSON MUST CHECK `
          + `Angie's task list for #${step.invoiceNumber} before this is run again.`);
      }
    }
  }
}

main()
  .then(async () => { await prisma.$disconnect(); process.exit(0); })
  .catch(async (err: any) => {
    console.error(`${TAG} failed:`, err?.stack ?? err?.message ?? err);
    await prisma.$disconnect();
    process.exit(1);
  });
