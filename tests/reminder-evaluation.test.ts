import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  evaluateReminders, summarizeReminderEvaluation, withinArizonaWindow, phoenixParts,
  arizonaWindowPassed, DAY10_OWNED_BY_HOURLY_SENDER,
  type ReminderCandidate, type ReminderEvaluationReaders, type SourceInvoice,
  type PriorSend, type SendChannel,
} from "../lib/reminder-evaluation";
import { resolveServiceType, serviceTypeIsConfirmed } from "../lib/reminder-service-type";

// Phoenix is UTC-7 all year. 09:05 Phoenix is 16:05 UTC.
const IN_WINDOW = new Date("2026-11-13T16:05:00Z");
const OUT_OF_WINDOW = new Date("2026-11-13T16:30:00Z");
const TWO_EXCLUSIONS = ["synthetic-client-excluded-a", "synthetic-client-excluded-b"];

// All identities, amounts and labels below are synthetic.
function candidate(patch: Partial<ReminderCandidate> = {}): ReminderCandidate {
  return {
    jobberInvoiceId: "synthetic-invoice", invoiceNumber: "9001", clientName: "Synthetic Client",
    jobberClientId: "synthetic-client", email: "synthetic@example.test", phone: "4805550100", ...patch,
  };
}
function sourceInvoice(patch: Partial<SourceInvoice> = {}): SourceInvoice {
  return {
    invoiceStatus: "past_due", totalCents: 13700, balanceCents: 13700,
    issuedDate: "2026-10-27T16:04:57Z", dueDate: "2026-11-03T07:00:00Z",
    clientId: "synthetic-client",
    clientTags: ["Irrigation Promotion"], lineItemNames: ["Irrigation Diagnostic Promotion"], ...patch,
  };
}
function readers(patch: Partial<ReminderEvaluationReaders> = {}): ReminderEvaluationReaders {
  return {
    readInvoice: async () => sourceInvoice(),
    matchContacts: async () => [{ id: "synthetic-contact", tags: ["irrigation"], dnd: false, phone: "+14805550100", email: "synthetic@example.test" }],
    cardsForContact: async () => [{ id: "synthetic-card", stage: "invoice overdue", status: "open" }],
    // Default: history read in full, nothing sent. Overridden per test.
    sendHistory: async () => ({ complete: true, sends: [] }),
    ...patch,
  };
}

/** Day 21 is the one milestone that uses two channels in the live ladder. */
const CHANNELS = (step: { dayPastDue: number; audience: string }): readonly SendChannel[] =>
  step.dayPastDue === 21 ? ["email", "sms"] : ["sms"];
function priorSend(patch: Partial<PriorSend> = {}): PriorSend {
  return { messageId: "synthetic-message", channel: "email", milestoneDay: 21,
    attribution: "exact", confirmed: true, ...patch };
}
const run = (opts: Partial<Parameters<typeof evaluateReminders>[0]> = {}) => evaluateReminders({
  candidates: [candidate()], readers: readers(), now: IN_WINDOW, verifiedExclusions: TWO_EXCLUSIONS,
  milestoneChannels: CHANNELS, ...opts,
});

// --- The 09:00 America/Phoenix window, and no catch-up ---

test("the window is 09:00 to 09:15 America/Phoenix inclusive of neither end minute 15", () => {
  const at = (iso: string) => withinArizonaWindow(new Date(iso));
  assert.equal(at("2026-11-13T15:59:59Z"), false, "08:59:59 Phoenix");
  assert.equal(at("2026-11-13T16:00:00Z"), true, "09:00 Phoenix");
  assert.equal(at("2026-11-13T16:14:59Z"), true, "09:14:59 Phoenix");
  assert.equal(at("2026-11-13T16:15:00Z"), false, "09:15 Phoenix");
  assert.equal(at("2026-11-13T16:30:00Z"), false, "09:30 Phoenix");
});

test("Phoenix does not shift for daylight saving, so the window holds all year", () => {
  // 16:00Z is 09:00 in Phoenix in both January and July.
  for (const iso of ["2026-01-15T16:00:00Z", "2026-07-15T16:00:00Z"]) {
    assert.equal(withinArizonaWindow(new Date(iso)), true, iso);
    assert.equal(phoenixParts(new Date(iso))?.hour, 9);
  }
});

test("an invalid clock is never inside the window", () => {
  assert.equal(withinArizonaWindow(new Date("not a date")), false);
  assert.equal(phoenixParts(new Date("not a date")), null);
});

test("outside the window nothing is evaluated and no catch-up is attempted", async () => {
  const plan = await run({ now: OUT_OF_WINDOW, readers: readers({
    readInvoice: async () => { throw new Error("must not read outside the window"); } }) });
  assert.equal(plan.state, "outside_window");
  assert.deepEqual(plan.rows, []);
  assert.ok(plan.notes.includes("outside_arizona_window_no_catch_up"));
  assert.equal(plan.sendsAttempted, 0);
});

test("a milestone whose day has passed is reported for a person, never replayed", async () => {
  // Due 2026-10-01: day 10 and day 15 are long past for an irrigation ladder.
  const plan = await run({ readers: readers({
    readInvoice: async () => sourceInvoice({ issuedDate: "2026-09-24T12:00:00Z", dueDate: "2026-10-01T07:00:00Z" }) }) });
  const row = plan.rows[0];
  assert.equal(row.decision, "not_due", "not eligible and not a hold");
  assert.ok(row.holds.some(hold => hold.includes("never replayed")), row.holds.join("; "));
  assert.equal(plan.rows.filter(r => r.decision === "eligible").length, 0);
});

// --- Service type: unknown or conflicting means hold, never maintenance ---

test("an absent GoHighLevel tag is silence, not an assertion of maintenance", () => {
  const resolution = resolveServiceType({
    jobberClientTags: ["Irrigation Promotion"],
    jobberLineItemNames: ["Irrigation Diagnostic Promotion"],
    ghlContactTags: [],
  });
  assert.equal(resolution.category, "irrigation", "Jobber decides");
  assert.equal(resolution.source, "jobber_only");
  // Since 2026-11-23 Jobber decides on its own. Silence from GoHighLevel is
  // still silence - it just no longer blocks a type Jobber has named.
  assert.equal(serviceTypeIsConfirmed(resolution), true, "Jobber alone is enough");
});

test("no Jobber signal resolves to unknown even when GoHighLevel claims irrigation", () => {
  const resolution = resolveServiceType({ jobberClientTags: [], jobberLineItemNames: [], ghlContactTags: ["irrigation"] });
  assert.equal(resolution.category, null);
  assert.equal(resolution.source, "unknown");
  assert.equal(serviceTypeIsConfirmed(resolution), false);
});

test("Jobber and GoHighLevel disagreeing is a conflict, not a tiebreak", () => {
  const resolution = resolveServiceType({
    jobberClientTags: ["Routine Maintenance"], jobberLineItemNames: ["Routine Maintenance"], ghlContactTags: ["irrigation"] });
  assert.equal(resolution.category, null);
  assert.equal(resolution.source, "conflict");
  assert.match(resolution.detail, /GoHighLevel contact is tagged irrigation/);
});

test("Jobber asserting both services at once is a conflict", () => {
  const resolution = resolveServiceType({
    jobberClientTags: ["Irrigation Promotion", "Routine Maintenance"], jobberLineItemNames: [], ghlContactTags: [] });
  assert.equal(resolution.source, "conflict");
  assert.equal(resolution.category, null);
});

test("an unreadable signal is not the same as an empty one", () => {
  assert.equal(resolveServiceType({ jobberClientTags: null, jobberLineItemNames: null, ghlContactTags: null }).source, "unknown");
});

test("agreement on irrigation is the only confirmed state", () => {
  const resolution = resolveServiceType({
    jobberClientTags: ["Irrigation Promotion"], jobberLineItemNames: ["Irrigation Diagnostic Promotion"], ghlContactTags: ["irrigation", "wbnk"] });
  assert.equal(resolution.category, "irrigation");
  assert.equal(resolution.source, "agreed");
  assert.equal(serviceTypeIsConfirmed(resolution), true);
});

test("evidence is labels only, carrying no contact details", () => {
  const resolution = resolveServiceType({
    jobberClientTags: ["Irrigation Promotion"], jobberLineItemNames: ["Irrigation Diagnostic Promotion"], ghlContactTags: ["irrigation"] });
  assert.deepEqual(resolution.evidence.jobber, ["Irrigation Promotion", "Irrigation Diagnostic Promotion"]);
  assert.deepEqual(resolution.evidence.ghl, ["irrigation"]);
});

test("an unresolved service type holds the invoice and chooses no ladder", async () => {
  const plan = await run({ readers: readers({
    readInvoice: async () => sourceInvoice({ clientTags: [], lineItemNames: ["Some Other Work"] }),
    matchContacts: async () => [{ id: "synthetic-contact", tags: [], dnd: false, phone: null, email: null }] }) });
  const row = plan.rows[0];
  assert.equal(row.decision, "held");
  assert.equal(row.category, null);
  assert.equal(row.milestoneDay, null, "no ladder was consulted");
  assert.ok(row.holds.some(hold => hold.startsWith("service_type_unknown")), row.holds.join("; "));
});

// --- Ambiguous destinations are held, never merged or guessed ---

test("two exactly matching contacts hold the invoice and nothing is merged", async () => {
  const plan = await run({ readers: readers({ matchContacts: async () => [
    { id: "synthetic-contact-a", tags: ["irrigation"], dnd: false, phone: "+14805550100", email: "synthetic@example.test" },
    { id: "synthetic-contact-b", tags: [], dnd: false, phone: "+14805550100", email: "synthetic@example.test" },
  ] }) });
  const row = plan.rows[0];
  assert.equal(row.decision, "held");
  assert.ok(row.holds.some(hold => hold.includes("ambiguous_destination_contacts: 2 exact matches, not merged")), row.holds.join("; "));
  // With no single contact there is no tag to corroborate with, so the type is
  // Jobber-only - which since 2026-11-23 is confirmation, so the ladder IS now
  // consulted. The ambiguous destination is what holds the row, and that is the
  // point: there is no single place to send.
  assert.equal(row.categorySource, "jobber_only");
  assert.ok(!row.holds.some(hold => hold.startsWith("service_type_")), row.holds.join("; "));
});

for (const [name, cards] of Object.entries({
  "no card": [],
  "two cards": [{ id: "a", stage: "invoice overdue", status: "open" }, { id: "b", stage: "invoice overdue", status: "open" }],
  "wrong stage": [{ id: "a", stage: "invoice sent", status: "open" }],
  "won card": [{ id: "a", stage: "closed out", status: "won" }],
})) {
  test(`${name} holds the invoice`, async () => {
    const plan = await run({ readers: readers({ cardsForContact: async () => cards as never }) });
    assert.equal(plan.rows[0].decision, "held");
    assert.ok(plan.rows[0].holds.length > 0);
  });
}

test("an opted-out destination holds the invoice", async () => {
  const plan = await run({ readers: readers({ matchContacts: async () => [
    { id: "synthetic-contact", tags: ["irrigation"], dnd: true, phone: "+14805550100", email: "synthetic@example.test" }] }) });
  assert.ok(plan.rows[0].holds.includes("destination_contact_opted_out"));
  assert.equal(plan.rows[0].decision, "held");
});

test("several unpaid invoices for one owner no longer hold any of them", async () => {
  // Reversed by the account owner's decision of 2026-11-23: this used to hold
  // every invoice, which silenced exactly the customers who owe the most. The
  // count is still reported, and `planDailyReminders` caps what one day can
  // actually deliver to one text and one email per customer.
  const plan = await run({ candidates: [
    candidate({ jobberInvoiceId: "synthetic-a", invoiceNumber: "9001" }),
    candidate({ jobberInvoiceId: "synthetic-b", invoiceNumber: "9002" }),
  ], readers: readers({ readInvoice: async (id) => sourceInvoice({ clientId: "synthetic-client" }) }) });
  assert.equal(plan.rows.length, 2);
  for (const row of plan.rows) {
    assert.ok(!row.holds.some(hold => hold.startsWith("owner_has_multiple_unpaid_invoices")), row.holds.join("; "));
    assert.equal(row.unpaidInvoicesForOwner, 2);
  }
});

// --- "No longer owes money" is reported separately from "not eligible" ---

for (const patch of [
  { invoiceStatus: "paid", balanceCents: 0 },
  { invoiceStatus: "void", balanceCents: 0 },
  { invoiceStatus: "bad_debt", balanceCents: 0 },
  { invoiceStatus: "past_due", balanceCents: 0 },
]) {
  test(`${patch.invoiceStatus} with a ${patch.balanceCents} balance reports no_longer_owes, not held`, async () => {
    const plan = await run({ readers: readers({ readInvoice: async () => sourceInvoice(patch) }) });
    assert.equal(plan.rows[0].decision, "no_longer_owes");
    const summary = summarizeReminderEvaluation(plan);
    assert.equal(summary.noLongerOwes, 1);
    assert.equal(summary.held, 0, "a settled invoice is not a hold");
    assert.equal(summary.eligible, 0);
  });
}

test("an unreadable source invoice holds rather than falling back to the cache", async () => {
  const plan = await run({ readers: readers({ readInvoice: async () => null }) });
  assert.deepEqual(plan.rows[0].holds, ["source_invoice_unreadable"]);
  assert.equal(plan.rows[0].decision, "held");
});

test("a changed or unknown owner on the fresh read holds the invoice", async () => {
  const plan = await run({ readers: readers({ readInvoice: async () => sourceInvoice({ clientId: "someone-else" }) }) });
  assert.ok(plan.rows[0].holds.includes("source_owner_unknown_or_changed"));
});

// --- The two verified exclusions gate everything reported as sendable ---

for (const [name, exclusions] of Object.entries({
  "none": null, "empty": [], "one": ["only-one"],
  "three": ["a", "b", "c"], "two that are the same": ["same", "same"],
})) {
  test(`${name} exclusion ids leaves them unverified and nothing eligible`, async () => {
    const plan = await run({ verifiedExclusions: exclusions as never });
    assert.equal(plan.exclusionsVerified, false);
    assert.equal(summarizeReminderEvaluation(plan).eligible, 0);
    assert.ok(plan.rows[0].holds.includes("exclusions_unverified"), plan.rows[0].holds.join("; "));
    assert.ok(plan.notes.some(note => note.startsWith("exclusions_unverified")));
  });
}

// Due 2026-10-23 makes today day 21, the internal notice. It is the only
// milestone this runner both owns and can clear, so it is the positive control.
const day21 = () => readers({ readInvoice: async () => sourceInvoice({ issuedDate: "2026-10-16T16:04:57Z", dueDate: "2026-10-23T07:00:00Z" }) });

test("exactly two distinct exclusion ids are required, and then an owned milestone can be eligible", async () => {
  const plan = await run({ readers: day21() });
  assert.equal(plan.exclusionsVerified, true);
  const row = plan.rows[0];
  assert.equal(row.decision, "eligible", row.holds.join("; "));
  assert.equal(row.milestoneDay, 21);
  assert.equal(row.audience, "internal");
  assert.equal(row.category, "irrigation");
  assert.equal(row.categorySource, "agreed");
  assert.deepEqual(row.holds, []);
  assert.equal(plan.sendsAttempted, 0, "eligible still means nothing was sent");
});

// --- Interlock: day 10 belongs to the hourly sender in lib/sync.ts ---

test("day 10 is never eligible here, even with everything else verified and in window", async () => {
  const plan = await run();
  assert.equal(plan.exclusionsVerified, true, "exclusions are NOT the reason");
  const row = plan.rows[0];
  assert.equal(row.milestoneDay, DAY10_OWNED_BY_HOURLY_SENDER);
  assert.notEqual(row.decision, "eligible");
  assert.ok(row.holds.some(h => h.includes("owned_by_hourly_sender")), row.holds.join("; "));
  assert.equal(plan.sendsAttempted, 0);
});

test("the day 10 interlock does not depend on the window, the flag or the exclusions", async () => {
  for (const exclusions of [null, ["only-one"], TWO_EXCLUSIONS]) {
    for (const now of [IN_WINDOW, OUT_OF_WINDOW]) {
      const plan = await evaluateReminders({
        candidates: [candidate()], readers: readers(), now,
        verifiedExclusions: exclusions, ignoreWindow: true,
      });
      const row = plan.rows[0];
      assert.notEqual(row.decision, "eligible", `${now.toISOString()} / ${exclusions}`);
      assert.ok(row.holds.some(h => h.includes("owned_by_hourly_sender")), row.holds.join("; "));
    }
  }
});

test("the two senders cannot overlap: this runner owns no milestone the hourly sender owns", async () => {
  // The hourly sender owns exactly day 10. Any row this runner calls eligible
  // must therefore carry a different milestone day.
  const plan = await run({ readers: day21() });
  for (const row of plan.rows.filter(r => r.decision === "eligible")) {
    assert.notEqual(row.milestoneDay, DAY10_OWNED_BY_HOURLY_SENDER);
  }
});

// --- A milestone whose 09:00 window has already closed is skipped outright ---

test("arizonaWindowPassed flips at 09:15 Phoenix and not before", () => {
  const at = (iso: string) => arizonaWindowPassed(new Date(iso));
  assert.equal(at("2026-11-13T15:59:59Z"), false, "08:59:59 Phoenix is before the window");
  assert.equal(at("2026-11-13T16:00:00Z"), false, "09:00 Phoenix is inside it");
  assert.equal(at("2026-11-13T16:14:59Z"), false, "09:14:59 Phoenix is inside it");
  assert.equal(at("2026-11-13T16:15:00Z"), true, "09:15 Phoenix has passed");
  assert.equal(at("2026-11-13T22:48:00Z"), true, "15:48 Phoenix has passed");
});

test("a review run after 09:15 marks today's milestone skipped, not pending exclusions", async () => {
  const plan = await evaluateReminders({
    candidates: [candidate()], readers: readers(), now: OUT_OF_WINDOW,
    verifiedExclusions: null, ignoreWindow: true,
  });
  const row = plan.rows[0];
  assert.equal(row.decision, "window_passed");
  assert.equal(row.milestoneDay, 10);
  assert.ok(row.holds.some(h => h.startsWith("window_passed_today:")), row.holds.join("; "));
  assert.ok(row.holds.some(h => h.includes("never replayed")), row.holds.join("; "));
  assert.ok(!row.holds.includes("exclusions_unverified"),
    "a skipped milestone is not waiting on the exclusions: " + row.holds.join("; "));
  assert.equal(plan.sendsAttempted, 0);
});

test("a skipped milestone names the next one instead of rescheduling itself", async () => {
  const plan = await evaluateReminders({
    candidates: [candidate()], readers: readers(), now: OUT_OF_WINDOW,
    verifiedExclusions: TWO_EXCLUSIONS, ignoreWindow: true,
  });
  const row = plan.rows[0];
  assert.equal(row.decision, "window_passed");
  const next = row.holds.find(h => h.startsWith("next_milestone:"));
  assert.ok(next, row.holds.join("; "));
  assert.match(next!, /day 15 on 2026-11-18/);
  assert.ok(!row.holds.some(h => h.includes("catch")), "no catch-up is proposed");
});

test("verified exclusions never revive a milestone whose window has closed", async () => {
  const plan = await evaluateReminders({
    candidates: [candidate()], readers: day21(), now: OUT_OF_WINDOW,
    verifiedExclusions: TWO_EXCLUSIONS, ignoreWindow: true,
  });
  assert.equal(plan.exclusionsVerified, true);
  assert.equal(plan.rows[0].decision, "window_passed", "owned, verified, in date - still skipped");
  assert.equal(summarizeReminderEvaluation(plan).eligible, 0);
  assert.equal(summarizeReminderEvaluation(plan).windowPassed, 1);
});

test("the scheduled runner after 09:15 produces no rows at all and no catch-up", async () => {
  const plan = await evaluateReminders({
    candidates: [candidate()], readers: readers(), now: OUT_OF_WINDOW,
    verifiedExclusions: TWO_EXCLUSIONS,
  });
  assert.equal(plan.state, "outside_window");
  assert.deepEqual(plan.rows, []);
  assert.ok(plan.notes.includes("outside_arizona_window_no_catch_up"));
  assert.equal(plan.sendsAttempted, 0);
});

test("a milestone that asserts a fee or policy is held until that evidence exists", async () => {
  // Due 2026-10-29 makes today day 15, whose copy asserts the 3% fee.
  const plan = await run({ readers: readers({
    readInvoice: async () => sourceInvoice({ issuedDate: "2026-10-22T12:00:00Z", dueDate: "2026-10-29T07:00:00Z" }) }) });
  const row = plan.rows[0];
  assert.equal(row.milestoneDay, 15);
  assert.equal(row.decision, "held");
  assert.ok(row.holds.some(hold => hold.startsWith("milestone_requires_unverified_facts: three_percent_fee_applied")), row.holds.join("; "));
});

// --- There is no send path and no GoHighLevel write path to disable ---

test("the evaluation module imports no sender and no GHL write", () => {
  const module = readFileSync(new URL("../lib/reminder-evaluation.ts", import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  for (const term of ["sendSms", "sendEmail", "notification-sender", "notification-dispatch", "leadconnectorhq", "fetch(", "ghlFetch"]) {
    assert.equal(module.includes(term), false, `${term} must not appear in the evaluator`);
  }
});

test("the runner script reports a send count that is structurally always zero", () => {
  const script = readFileSync(new URL("../scripts/reminder-evaluate-cron.ts", import.meta.url), "utf8");
  for (const term of ["notification-sender", "notification-dispatch", "sendSms", "sendEmail", "setOpportunityDueDate", "createContact", "syncGhlInvoicePipeline"]) {
    assert.equal(script.includes(term), false, `${term} must not be reachable from the runner`);
  }
  const plan = { mode: "evaluate" as const, state: "completed" as const, phoenixDate: "2026-11-13",
    exclusionsVerified: true, sendsAttempted: 0 as const, rows: [], notes: [] };
  assert.equal(summarizeReminderEvaluation(plan).sendsAttempted, 0);
});

test("the readers module issues no provider mutation", () => {
  const module = readFileSync(new URL("../lib/reminder-evaluation-readers.ts", import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.equal(module.includes("mutation"), false);
  for (const writer of ["createContact", "setOpportunityDueDate", "addTag", "updateOpportunity"]) {
    assert.equal(module.includes(writer), false, `${writer} must not be imported`);
  }
});

test("the store writes only the two evaluation tables", () => {
  const module = readFileSync(new URL("../lib/reminder-evaluation-store.ts", import.meta.url), "utf8");
  for (const table of ["invoiceRecord", "customer", "syncRun", "jobberAuth", "notificationEvent"]) {
    assert.equal(module.includes(table), false, `${table} must not be written by the evaluation store`);
  }
  assert.ok(module.includes("reminderEvaluationRun.create"));
});

test("every run is recorded, including one that evaluated nothing", async () => {
  const plan = await run({ now: OUT_OF_WINDOW });
  const summary = summarizeReminderEvaluation(plan);
  assert.equal(summary.state, "outside_window");
  assert.equal(summary.candidates, 0);
  assert.equal(summary.phoenixDate, "2026-11-13", "the date is still recorded so an absent row means it did not run");
});

// --- Prior-send suppression -------------------------------------------------
// Each case is separate on purpose. The key is the exact triple
// (this invoice, today's milestone day, channel). Nothing here infers a match
// from due-date arithmetic.

const hold = (row: { holds: string[] }, prefix: string) =>
  row.holds.find(entry => entry.startsWith(prefix)) ?? null;

test("complete history with no matching send lets an otherwise eligible invoice through", async () => {
  const plan = await run({ readers: readers({
    ...day21(),
    sendHistory: async () => ({ complete: true, sends: [] }) }) });
  const row = plan.rows[0];
  assert.equal(row.decision, "eligible", row.holds.join("; "));
  assert.deepEqual(row.holds, []);
  assert.deepEqual(row.channels, [
    { channel: "email", decision: "eligible", reason: null },
    { channel: "sms", decision: "eligible", reason: null },
  ]);
  assert.equal(summarizeReminderEvaluation(plan).channelsSuppressed, 0);
  assert.equal(plan.sendsAttempted, 0);
});

test("a confirmed Day 21 EMAIL already sent suppresses the email and leaves the SMS", async () => {
  const plan = await run({ readers: readers({
    ...day21(),
    sendHistory: async () => ({ complete: true, sends: [priorSend({ channel: "email", messageId: "FkwjbLJWmbn7USYDJ7fP" })] }) }) });
  const row = plan.rows[0];
  assert.deepEqual(row.channels, [
    { channel: "email", decision: "suppressed",
      reason: "already_sent_by_ghl: day 21 email as FkwjbLJWmbn7USYDJ7fP" },
    { channel: "sms", decision: "eligible", reason: null },
  ]);
  assert.equal(hold(row, "already_sent_all_channels"), null, "the SMS is still open");
  assert.equal(plan.sendsAttempted, 0);
});

test("a confirmed Day 21 SMS already sent suppresses the SMS and leaves the email", async () => {
  const plan = await run({ readers: readers({
    ...day21(),
    sendHistory: async () => ({ complete: true, sends: [priorSend({ channel: "sms", messageId: "synthetic-sms-1" })] }) }) });
  const row = plan.rows[0];
  assert.deepEqual(row.channels, [
    { channel: "email", decision: "eligible", reason: null },
    { channel: "sms", decision: "suppressed",
      reason: "already_sent_by_ghl: day 21 sms as synthetic-sms-1" },
  ]);
  assert.equal(hold(row, "already_sent_all_channels"), null);
});

test("both channels already sent holds the whole row", async () => {
  const plan = await run({ readers: readers({
    ...day21(),
    sendHistory: async () => ({ complete: true, sends: [
      priorSend({ channel: "email", messageId: "synthetic-email-1" }),
      priorSend({ channel: "sms", messageId: "synthetic-sms-1" })] }) }) });
  const row = plan.rows[0];
  assert.equal(row.decision, "held");
  assert.equal(hold(row, "already_sent_all_channels"),
    "already_sent_all_channels: day 21 (email=synthetic-email-1, sms=synthetic-sms-1)");
  assert.equal(summarizeReminderEvaluation(plan).channelsSuppressed, 2);
  assert.equal(summarizeReminderEvaluation(plan).eligible, 0);
});

test("a different invoice's reminder suppresses nothing", async () => {
  const plan = await run({ readers: readers({
    ...day21(),
    sendHistory: async () => ({ complete: true, sends: [
      // Same owner, same milestone day, same channels - but a DIFFERENT invoice.
      priorSend({ channel: "email", messageId: "other-email", attribution: "other_invoice" }),
      priorSend({ channel: "sms", messageId: "other-sms", attribution: "other_invoice" })] }) }) });
  const row = plan.rows[0];
  assert.equal(row.decision, "eligible", row.holds.join("; "));
  assert.deepEqual(row.holds, []);
  assert.deepEqual(row.channels.map(entry => entry.decision), ["eligible", "eligible"]);
});

test("a send for a different milestone day does not suppress today's", async () => {
  const plan = await run({ readers: readers({
    ...day21(),
    sendHistory: async () => ({ complete: true, sends: [priorSend({ milestoneDay: 15, channel: "sms" })] }) }) });
  const row = plan.rows[0];
  assert.equal(row.decision, "eligible", row.holds.join("; "));
  assert.deepEqual(row.channels.map(entry => entry.decision), ["eligible", "eligible"]);
});

test("an untieable message neither blocks nor suppresses", async () => {
  // This test used to assert the opposite: an ambiguous message held the rung.
  // Removed on the owner's instruction (2026-11-30). A message that cannot be
  // tied to this invoice AND a rung is no evidence either way, so it does
  // nothing at all — it does not hold, and it does not count as a send.
  const plan = await run({ readers: readers({
    ...day21(),
    sendHistory: async () => ({ complete: true, sends: [priorSend({ attribution: "ambiguous", messageId: "amb-1" })] }) }) });
  const row = plan.rows[0];
  assert.equal(row.decision, "eligible", row.holds.join("; "));
  assert.equal(hold(row, "ambiguous_send_attribution"), null, "no attribution hold any more");
  assert.deepEqual(row.channels.map(entry => entry.decision), ["eligible", "eligible"],
    "an untieable message is still not proof of a send");
  assert.ok(plan.notes.some(note => /prior_sends_not_tieable: .*1 past message/.test(note)),
    `the set-aside history must still be reported: ${plan.notes.join(" | ")}`);
});

test("a pre-issue message cannot block a rung, whatever the opt-in says", async () => {
  // The July 8 case: a text months before the invoice existed, naming no
  // invoice and no day, which used to block every rung for that customer.
  for (const optIn of [undefined, false, true] as const) {
    const plan = await run({
      readers: readers({ ...day21(), sendHistory: async () => ({ complete: true,
        sends: [priorSend({ attribution: "predates_invoice", messageId: "july-8" })] }) }),
      ...(optIn === undefined ? {} : { priorSendIgnoresPreIssueMessages: optIn }) });
    const row = plan.rows[0];
    assert.equal(row.decision, "eligible", `optIn=${optIn}: ${row.holds.join("; ")}`);
  }
});

test("an uncertain send attempt holds", async () => {
  const plan = await run({ readers: readers({
    ...day21(),
    sendHistory: async () => ({ complete: true, sends: [priorSend({ confirmed: false, messageId: "maybe-1" })] }) }) });
  const row = plan.rows[0];
  assert.equal(row.decision, "held");
  assert.equal(hold(row, "uncertain_send_attempt"),
    "uncertain_send_attempt: maybe-1 may or may not have gone out");
  assert.equal(row.channels.find(entry => entry.channel === "email")?.decision, "eligible",
    "an unconfirmed attempt is not counted as a send");
});

test("incomplete history holds and names the reason", async () => {
  const plan = await run({ readers: readers({
    ...day21(),
    sendHistory: async () => ({ complete: false, incompleteReason: "conversations search paged out at 100", sends: [] }) }) });
  const row = plan.rows[0];
  assert.equal(row.decision, "held");
  assert.equal(hold(row, "send_history_incomplete"),
    "send_history_incomplete: conversations search paged out at 100");
});

test("history that cannot be read at all holds", async () => {
  for (const history of [null, undefined]) {
    const base = day21();
    const plan = await run({ readers: history === undefined
      ? { readInvoice: base.readInvoice, matchContacts: base.matchContacts, cardsForContact: base.cardsForContact }
      : readers({ ...base, sendHistory: async () => null }) });
    const row = plan.rows[0];
    assert.equal(row.decision, "held", String(history));
    assert.equal(hold(row, "send_history_unavailable"),
      "send_history_unavailable: cannot prove this milestone was not already sent",
      String(history));
  }
});

test("a send with no channel or no milestone day no longer holds", async () => {
  // It used to hold on `send_detail_unknown` "rather than guessing". It still
  // does not guess — it just stops blocking. A message naming the invoice but
  // no rung (which is every message that names an invoice number) is set aside.
  // What keeps a rung from going out twice is our own ledger's unique key, not
  // this reading of GoHighLevel history.
  for (const patch of [{ channel: null }, { milestoneDay: null }] as const) {
    const plan = await run({ readers: readers({
      ...day21(), sendHistory: async () => ({ complete: true, sends: [priorSend(patch)] }) }) });
    const row = plan.rows[0];
    assert.equal(row.decision, "eligible", `${JSON.stringify(patch)}: ${row.holds.join("; ")}`);
    assert.equal(hold(row, "send_detail_unknown"), null);
    assert.deepEqual(row.channels.map(entry => entry.decision), ["eligible", "eligible"],
      "and it is still not counted as a send");
  }
});

test("a milestone with no declared channel policy holds", async () => {
  for (const channels of [undefined, () => null, () => []] as const) {
    const plan = await run({ readers: readers(day21()), milestoneChannels: channels });
    const row = plan.rows[0];
    assert.equal(row.decision, "held");
    assert.equal(hold(row, "milestone_channels_undeclared"),
      "milestone_channels_undeclared: no channel policy supplied for this milestone");
    assert.deepEqual(row.channels, []);
  }
});

test("suppression never turns into a send: sendsAttempted stays 0 in every case", async () => {
  const histories = [
    { complete: true, sends: [] },
    { complete: true, sends: [priorSend()] },
    { complete: true, sends: [priorSend({ attribution: "ambiguous" })] },
    { complete: true, sends: [priorSend({ confirmed: false })] },
    { complete: false, sends: [] },
  ] as const;
  for (const history of histories) {
    const plan = await run({ readers: readers({ ...day21(), sendHistory: async () => history }) });
    assert.equal(plan.sendsAttempted, 0);
  }
});

// --- Settled is decided by the balance, never by Jobber's label alone ---
//
// Added 2026-11-28. Until then `SETTLED_STATUSES` reported anything Jobber
// labelled `paid` as "no longer owes", whatever the balance said - so every
// refunded and part-paid invoice silently left the ladder. #6830 came back
// `status=paid balance=6000` with $60 still owing and was reported settled.

const settlementRun = (patch: Partial<SourceInvoice>) =>
  run({ readers: readers({ readInvoice: async () => sourceInvoice(patch) }) });

test("a paid label with money still owing is chased, not reported settled", async () => {
  // The exact shape of #6830: Jobber still says paid, the balance says $60.
  const plan = await settlementRun({ invoiceStatus: "paid", totalCents: 6000, balanceCents: 6000 });
  const [row] = plan.rows;
  assert.notEqual(row.decision, "no_longer_owes");
  assert.ok(!row.holds.some(hold => hold.startsWith("settled_in_source")));
  assert.ok(!row.holds.some(hold => hold.startsWith("source_status_not_open")));
  assert.equal(row.balanceCents, 6000);
  assert.equal(row.milestoneDay, 10);
});

test("the paid label makes no difference at all: it decides exactly as an open one does", async () => {
  // THE REAL ASSERTION. Rather than naming one expected outcome, this proves the
  // label has stopped mattering: the same invoice under `paid` and under
  // `past_due` reaches the same decision, the same holds and the same rung. If
  // some later gate holds it, it holds both of them for the same reason.
  const amounts = { totalCents: 6000, balanceCents: 6000 } as const;
  const paid = await settlementRun({ invoiceStatus: "paid", ...amounts });
  const open = await settlementRun({ invoiceStatus: "past_due", ...amounts });
  assert.equal(paid.rows[0].decision, open.rows[0].decision);
  assert.deepEqual(paid.rows[0].holds, open.rows[0].holds);
  assert.equal(paid.rows[0].milestoneDay, open.rows[0].milestoneDay);
  assert.equal(paid.rows[0].audience, open.rows[0].audience);
  // The only difference is the note that says the label was overridden.
  assert.ok(paid.notes.some(note => note.startsWith("chased_despite_paid_label")));
  assert.ok(!open.notes.some(note => note.startsWith("chased_despite")));
});

test("chasing a paid-labelled invoice is recorded in the run's notes, not hidden", async () => {
  const plan = await settlementRun({ invoiceStatus: "paid", totalCents: 6000, balanceCents: 6000 });
  assert.ok(plan.notes.some(note => note === "chased_despite_paid_label: #9001 balance=6000"),
    JSON.stringify(plan.notes));
});

test("a paid label with nothing owing is still settled", async () => {
  const plan = await settlementRun({ invoiceStatus: "paid", totalCents: 13700, balanceCents: 0 });
  assert.equal(plan.rows[0].decision, "no_longer_owes");
  assert.ok(plan.rows[0].holds.some(hold => hold.startsWith("settled_in_source")));
});

test("an open label with nothing owing is settled, exactly as before", async () => {
  for (const status of ["past_due", "awaiting_payment"]) {
    const plan = await settlementRun({ invoiceStatus: status, balanceCents: 0 });
    assert.equal(plan.rows[0].decision, "no_longer_owes", status);
  }
  // A credit balance is not a debt either.
  const credit = await settlementRun({ invoiceStatus: "past_due", balanceCents: -500 });
  assert.equal(credit.rows[0].decision, "no_longer_owes");
});

test("void and bad debt are never chased, whatever the balance says", async () => {
  // These are off the books. A balance on one of them is not a receivable, and
  // a balance-only test would have let both through.
  for (const status of ["void", "bad_debt"]) {
    const plan = await settlementRun({ invoiceStatus: status, totalCents: 13700, balanceCents: 13700 });
    assert.equal(plan.rows[0].decision, "no_longer_owes", status);
    assert.ok(plan.rows[0].holds.some(hold => hold.startsWith("settled_in_source")), status);
    assert.ok(!plan.notes.some(note => note.startsWith("chased_despite")), status);
  }
});

test("a draft keeps its old answer and is refused by name", async () => {
  const plan = await settlementRun({ invoiceStatus: "draft", totalCents: 13700, balanceCents: 13700 });
  assert.notEqual(plan.rows[0].decision, "eligible");
  assert.ok(plan.rows[0].holds.includes("source_status_not_open: draft"));
});

test("a paid label only gets through when the amounts actually prove the debt", async () => {
  // A balance above the total is not a bigger debt, it is a figure this code
  // does not understand - so the paid label is refused by name again.
  const above = await settlementRun({ invoiceStatus: "paid", totalCents: 6000, balanceCents: 9000 });
  assert.ok(above.rows[0].holds.includes("source_status_not_open: paid"));
  assert.notEqual(above.rows[0].decision, "eligible");

  // An unreadable total proves nothing either.
  const noTotal = await settlementRun({ invoiceStatus: "paid", totalCents: null, balanceCents: 6000 });
  assert.ok(noTotal.rows[0].holds.includes("source_status_not_open: paid"));

  // And a negative total is not a debt.
  const negative = await settlementRun({ invoiceStatus: "paid", totalCents: -6000, balanceCents: 6000 });
  assert.ok(negative.rows[0].holds.includes("source_status_not_open: paid"));
});

test("an unrecognised status is still refused by name, not chased", async () => {
  for (const status of ["weird", "", "PAID_IN_FULL", "pending"]) {
    const plan = await settlementRun({ invoiceStatus: status, totalCents: 6000, balanceCents: 6000 });
    assert.notEqual(plan.rows[0].decision, "eligible", status);
    assert.ok(plan.rows[0].holds.some(hold => hold.startsWith("source_status_not_open")), status);
  }
});

test("an open label with an unreadable balance still holds on the balance", async () => {
  const plan = await settlementRun({ invoiceStatus: "past_due", balanceCents: null });
  assert.ok(plan.rows[0].holds.includes("source_balance_unknown"));
});

test("the evaluator imports the one settlement rule instead of keeping its own list", () => {
  const code = readFileSync("lib/reminder-evaluation.ts", "utf8");
  assert.ok(code.includes('from "./invoice-settlement"'));
  assert.ok(code.includes("invoiceSettlement(status, source.totalCents, balance)"));
  // The local list is gone from the code. It survives only in the comment that
  // records what it used to do and why it was wrong.
  const live = code.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");
  assert.ok(!live.includes("SETTLED_STATUSES"));
});
