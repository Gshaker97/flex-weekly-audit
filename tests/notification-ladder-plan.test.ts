import test from "node:test";
import assert from "node:assert/strict";
import { planLadderStep, planLadderDay, type LadderStepInput } from "../lib/notification-ladder-plan";
import { OWNER_DAY10_SMS_BODY } from "../lib/notification-copy-policy";
import { PROPOSED_DAY15_SMS_FEE_WARNING_BODY } from "../lib/notification-day15-pilot";
import {
  DAY20_SMS_BODY, DAY25_SMS_BODY, DAY30_SMS_BODY_SUSPENDED, DAY30_SMS_BODY_UNVERIFIED,
  bodyAssertsASuspension, type SuspensionEvidence,
} from "../lib/notification-ladder-copy";
import {
  OWNER_DAY15_ASSERTED_BODY, OWNER_DAY30_ASSERTED_BODY, DAY30_ASSERTED_BODIES,
} from "../lib/ladder-owner-copy";
import { readFileSync } from "node:fs";

/**
 * The one worker's judgement, for every rung of the ladder.
 *
 * The property that matters most is negative: for any input that is unknown,
 * unreadable, unowned, out of range or merely unconvincing, the answer is a
 * hold with a reason - never a send. Most of these tests are that property,
 * because a reminder that goes out wrongly is a false statement about a
 * customer's account, and one that silently does not go out is what the audit
 * exists to catch.
 */

const TODAY = "2026-11-19";
const CLIENT = "jobber-client-1";
const ANGIE = { userId: "angie-user-id", displayName: "Angie Wiggins", approvalRef: "owner-2026-11-19" };

/** Jobber's own arithmetic proof of a 3% fee on invoice "inv-1": $4.80 on $160. */
const FEE_PROVEN = {
  source: "jobber-invoice-line-item" as const,
  invoiceId: "inv-1",
  lineItemName: "Late fee",
  feeMinor: 480,
  baseMinor: 16_000,
  observedAt: "2026-11-30T16:00:00.000Z",
  evidenceRef: "jobber-line-item-1",
};
const SUSPENDED: SuspensionEvidence = {
  source: "operator-recorded-suspension", jobberClientId: CLIENT,
  suspendedOn: "2026-11-15", observedAt: "2026-11-18T16:00:00.000Z", evidenceRef: "susp-1",
};

const step = (over: Partial<LadderStepInput> = {}): LadderStepInput => ({
  dayPastDue: 20, category: "maintenance", scheduledOn: TODAY, today: TODAY,
  invoiceId: "inv-1", invoiceNumber: "7226", balanceMinor: 16_000, currency: "USD",
  invoiceIssuedOn: "2026-10-01", jobberClientId: CLIENT,
  homeownerContactId: "contact-1", assignee: ANGIE,
  holds: [], alreadySent: false, suspensionEvidence: null, ...over,
});

const reasons = (over: Partial<LadderStepInput>) => {
  const action = planLadderStep(step(over));
  assert.equal(action.kind, "hold", `expected a hold, got ${action.kind}`);
  return action.kind === "hold" ? action.reasons : [];
};

// ------------------------------------------------------- every rung's words

test("each homeowner rung sends its own pinned text", () => {
  for (const [day, body] of [[10, OWNER_DAY10_SMS_BODY], [20, DAY20_SMS_BODY], [25, DAY25_SMS_BODY]] as const) {
    const action = planLadderStep(step({ dayPastDue: day }));
    assert.equal(action.kind, "send_message", `day ${day}`);
    if (action.kind !== "send_message") return;
    assert.equal(action.body, body, `day ${day}`);
    assert.equal(action.contactId, "contact-1");
    assert.equal(action.dayPastDue, day);
  }
});

test("day 15 speaks with no written policy configured at all", () => {
  // Was the one rung that stayed silent without an external citation. The
  // owner removed that requirement on 2026-11-30: it now sends like the rest.
  const action = planLadderStep(step({ dayPastDue: 15 }));
  assert.equal(action.kind, "send_message", "day 15 must not hold for want of a policy citation");
  if (action.kind !== "send_message") return;
  assert.equal(action.body, PROPOSED_DAY15_SMS_FEE_WARNING_BODY);
  assert.match(action.body, /may apply/);
  assert.ok(!/has been applied/.test(action.body), "never assert the fee without Jobber's proof");
  assert.equal(action.assertedCopy, false);
  assert.equal(action.assertedCopyHeldReason, "no_late_fee_on_this_invoice_in_jobber");
  assert.deepEqual([...action.channels], ["sms", "email"]);
});

test("day 15 asserts the fee only when Jobber proves it on THIS invoice", () => {
  const proven = planLadderStep(step({ dayPastDue: 15, feeEvidence: FEE_PROVEN }));
  assert.equal(proven.kind, "send_message");
  if (proven.kind === "send_message") {
    assert.equal(proven.body, OWNER_DAY15_ASSERTED_BODY);
    assert.match(proven.body, /has been applied/);
    assert.equal(proven.assertedCopy, true);
    assert.equal(proven.assertedCopyHeldReason, null);
  }

  // Another invoice's fee proves nothing about this one.
  const wrongInvoice = planLadderStep(step({
    dayPastDue: 15, feeEvidence: { ...FEE_PROVEN, invoiceId: "inv-2" } }));
  assert.equal(wrongInvoice.kind, "send_message");
  if (wrongInvoice.kind === "send_message") {
    assert.equal(wrongInvoice.body, PROPOSED_DAY15_SMS_FEE_WARNING_BODY);
    assert.equal(wrongInvoice.assertedCopy, false);
  }

  // A fee that is not 3% proves nothing either.
  const notThreePercent = planLadderStep(step({
    dayPastDue: 15, feeEvidence: { ...FEE_PROVEN, feeMinor: 500 } }));
  assert.equal(notThreePercent.kind, "send_message");
  if (notThreePercent.kind === "send_message") {
    assert.equal(notThreePercent.body, PROPOSED_DAY15_SMS_FEE_WARNING_BODY);
    assert.equal(notThreePercent.assertedCopy, false);
  }
});

test("the invoice issue date no longer gates day 15", () => {
  // The policy effective-date rule went with the citation. An old invoice is
  // reminded like any other; what it may SAY is still decided by Jobber.
  for (const issued of ["2025-12-31", null] as const) {
    const action = planLadderStep(step({ dayPastDue: 15, invoiceIssuedOn: issued }));
    assert.equal(action.kind, "send_message", `issued=${issued}`);
    if (action.kind === "send_message") {
      assert.equal(action.body, PROPOSED_DAY15_SMS_FEE_WARNING_BODY);
      assert.equal(action.assertedCopy, false);
    }
  }
});

test("no module reads a late-fee policy environment variable any more", () => {
  for (const file of [
    "lib/notification-ladder-plan.ts", "lib/ladder-owner-copy.ts",
    "scripts/ladder-send.ts", "scripts/ladder-morning-cron.ts",
  ]) {
    const code = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.ok(!/FLEXX_LATE_FEE_POLICY/.test(code), `${file} still reads a policy variable`);
    assert.ok(!/writtenPolicyEvidence/.test(code), `${file} still builds policy evidence`);
  }
});

test("day 30 tells the truth about suspension either way", () => {
  // Nothing records suspensions, so this is the path every real invoice takes.
  const unproven = planLadderStep(step({ dayPastDue: 30 }));
  assert.equal(unproven.kind, "send_message");
  if (unproven.kind === "send_message") {
    assert.equal(unproven.body, DAY30_SMS_BODY_UNVERIFIED);
    assert.ok(!/have been temporarily suspended/.test(unproven.body));
  }
  // With proof, the owner's own asserted wording (2026-11-29) is what sends.
  const proven = planLadderStep(step({ dayPastDue: 30, suspensionEvidence: SUSPENDED }));
  assert.equal(proven.kind, "send_message");
  if (proven.kind === "send_message") {
    assert.equal(proven.body, OWNER_DAY30_ASSERTED_BODY);
    assert.match(proven.body, /have been temporarily suspended/);
    // The superseded asserted body must still make the same claim, so the two
    // cannot drift into disagreeing about what "asserted" means.
    assert.ok(DAY30_ASSERTED_BODIES.every(bodyAssertsASuspension));
  }
});

test("suspension evidence for a DIFFERENT client does not change day 30's words", () => {
  const action = planLadderStep(step({
    dayPastDue: 30, suspensionEvidence: { ...SUSPENDED, jobberClientId: "someone-else" } }));
  assert.equal(action.kind, "send_message");
  if (action.kind === "send_message") assert.equal(action.body, DAY30_SMS_BODY_UNVERIFIED);
});

// --------------------------------------------------------- the internal rungs

test("day 21 and day 35 produce Angie's tasks, not texts", () => {
  for (const [day, kind] of [[21, "day21-call"], [35, "day35-collections"]] as const) {
    const action = planLadderStep(step({ dayPastDue: day }));
    assert.equal(action.kind, "create_task", `day ${day}`);
    if (action.kind !== "create_task") return;
    assert.equal(action.taskKind, kind);
    assert.equal(action.request.assignee.userId, ANGIE.userId);
    assert.equal(action.request.dueOn, TODAY);
    assert.equal(action.request.invoiceNumber, "7226");
  }
});

test("an internal rung with nobody to own it is held", () => {
  assert.deepEqual([...reasons({ dayPastDue: 21, assignee: null })], ["no_assignee"]);
  assert.ok(reasons({ dayPastDue: 21, assignee: { ...ANGIE, approvalRef: "" } })
    .includes("assignee_not_approved"));
});

test("a task with no contact to hang off is held, not created loose", () => {
  assert.ok(reasons({ dayPastDue: 21, homeownerContactId: null }).includes("contact_id_unusable"));
});

// -------------------------------------------------- the ladder's own shape

test("irrigation stops at 21: no day 25 or 30 text for an irrigation invoice", () => {
  for (const day of [20, 25, 30, 35]) {
    assert.deepEqual([...reasons({ category: "irrigation", dayPastDue: day })],
      ["day_is_not_a_rung_of_this_ladder"], `irrigation day ${day}`);
  }
  // The rungs it does have still work.
  assert.equal(planLadderStep(step({ category: "irrigation", dayPastDue: 10 })).kind, "send_message");
  assert.equal(planLadderStep(step({ category: "irrigation", dayPastDue: 21 })).kind, "create_task");
});

test("a day that is not on any ladder is held", () => {
  for (const day of [1, 9, 14, 22, 36, 100, -5, 1.5]) {
    assert.ok(reasons({ dayPastDue: day }).includes("day_is_not_a_rung_of_this_ladder"), `day ${day}`);
  }
});

// ------------------------------------------------------------- dates

test("a rung that is not today is not acted on, and is not an error", () => {
  const future = planLadderStep(step({ scheduledOn: "2026-11-25" }));
  assert.deepEqual(future, { kind: "not_due", dayPastDue: 20, reason: "future" });
  // A missed day is never replayed: catching up is a person's decision.
  const past = planLadderStep(step({ scheduledOn: "2026-11-01" }));
  assert.deepEqual(past, { kind: "not_due", dayPastDue: 20, reason: "already_past" });
});

test("unreadable dates are held", () => {
  assert.deepEqual([...reasons({ scheduledOn: "19/11/2026" })], ["ladder_dates_unreadable"]);
  assert.deepEqual([...reasons({ today: "" })], ["ladder_dates_unreadable"]);
});

// ------------------------------------------- silence is the default

test("upstream holds are passed through and never cleared", () => {
  const out = reasons({ holds: ["contact_opted_out", "ambiguous_destination_contacts"] });
  assert.ok(out.includes("contact_opted_out"));
  assert.ok(out.includes("ambiguous_destination_contacts"));
});

test("an unknown send history is a hold, not an assumption that nothing went out", () => {
  assert.deepEqual([...reasons({ alreadySent: null })], ["send_history_unknown"]);
  assert.deepEqual([...reasons({ alreadySent: undefined as never })], ["send_history_unknown"]);
  assert.deepEqual([...reasons({ alreadySent: true })], ["already_sent_on_this_channel"]);
});

test("nothing owed means nothing is sent", () => {
  for (const balance of [0, -1, -16_000, 1.5, Number.NaN]) {
    assert.ok(reasons({ balanceMinor: balance as number }).includes("balance_not_positive"), String(balance));
  }
});

test("a missing destination, invoice or currency is a hold", () => {
  assert.deepEqual([...reasons({ homeownerContactId: null })], ["no_usable_homeowner_contact"]);
  assert.deepEqual([...reasons({ homeownerContactId: "a/b" })], ["no_usable_homeowner_contact"]);
  assert.ok(reasons({ invoiceId: "" }).includes("invoice_id_missing"));
  assert.ok(reasons({ invoiceNumber: "  " }).includes("invoice_number_missing"));
  assert.ok(reasons({ currency: "dollars" }).includes("currency_unusable"));
});

test("a wholly malformed step is held rather than thrown", () => {
  for (const bad of [null, undefined, 42, "step"]) {
    const action = planLadderStep(bad as never);
    assert.equal(action.kind, "hold");
  }
});

test("every reason is reported at once, deduplicated and sorted", () => {
  const out = reasons({ invoiceId: "", currency: "x", balanceMinor: 0, alreadySent: null,
    holds: ["dup", "dup"] });
  assert.ok(out.length >= 4);
  assert.deepEqual([...out], [...out].sort());
  assert.equal(new Set(out).size, out.length);
});

// ----------------------------------------------------- a whole morning

test("a day's plan accounts for every step handed to it", () => {
  const plan = planLadderDay([
    step({ dayPastDue: 10 }),
    step({ dayPastDue: 15 }),
    step({ dayPastDue: 20 }),
    step({ dayPastDue: 21 }),
    step({ dayPastDue: 25, holds: ["contact_opted_out"] }),
    step({ dayPastDue: 30, scheduledOn: "2026-12-01" }),
  ], TODAY);
  assert.equal(plan.actions.length, 6);
  // One "send" is one customer message, delivered as a text AND an email, so
  // the text and email counts equal the send count rather than doubling it.
  assert.deepEqual(plan.summary, { sends: 3, texts: 3, emails: 3, tasks: 1, companionTasks: 1, holds: 1, notDue: 1 });
  // The counts must sum: a step cannot fall out of the plan unnoticed.
  const { sends, tasks, holds, notDue } = plan.summary;
  assert.equal(sends + tasks + holds + notDue, plan.actions.length);
  assert.deepEqual([...plan.holdReasons], ["contact_opted_out"]);
});

test("the plan imposes its own run date on every step", () => {
  // A step carrying yesterday's date cannot make itself due by saying so.
  const plan = planLadderDay([step({ today: "2026-01-01" })], TODAY);
  assert.equal(plan.today, TODAY);
  assert.equal(plan.actions[0].kind, "send_message");
});

test("an empty or unusable list plans nothing rather than failing", () => {
  for (const bad of [[], null, undefined, "steps"]) {
    const plan = planLadderDay(bad as never, TODAY);
    assert.equal(plan.actions.length, 0);
    assert.deepEqual(plan.summary, { sends: 0, texts: 0, emails: 0, tasks: 0, companionTasks: 0, holds: 0, notDue: 0 });
  }
});

// ---------------------------------------------------------------------------
// Day 15 also asks the office to add the 3% late fee.
// The printed maintenance protocol pairs the day 15 customer message with
// "OFFICE ADMIN WILL RECEIVE A TEXT AND EMAIL TO ADD LATE FEE". Nothing did it,
// which is why 94 invoices crossed day 15 without gaining a fee.
// ---------------------------------------------------------------------------
test("day 15 maintenance raises an office task ALONGSIDE the customer message", () => {
  const assignee = { userId: "angieUser123", displayName: "Angie", approvalRef: "owner-approved-test" };
  const rung = step({ dayPastDue: 15, category: "maintenance", assignee });
  const plan = planLadderDay([rung], rung.today);
  const action = plan.actions[0];

  assert.equal(action.kind, "send_message", "the customer still gets their message");
  if (action.kind !== "send_message") return;
  assert.equal(action.companionTaskKind, "day15-late-fee");
  assert.ok(action.companionTask, "the office task is built");
  assert.equal(action.companionTask?.kind, "day15-late-fee");
  assert.equal(action.companionTask?.assignee.userId, "angieUser123");
  assert.equal(action.companionTask?.invoiceNumber, rung.invoiceNumber);
  assert.deepEqual(action.companionTaskHeldReasons, []);
  assert.equal(plan.summary.companionTasks, 1);
});

test("no other rung raises an office task, and irrigation day 15 never does", () => {
  // 15 and 30 are the two companion days; 30 was added 2026-12-22 for the
  // protocol's "remove from schedule" alert, so it is no longer in this list.
  const assignee = { userId: "angieUser123", displayName: "Angie", approvalRef: "owner-approved-test" };
  for (const day of [10, 20, 25]) {
    const rung = step({ dayPastDue: day, category: "maintenance", assignee });
    const action = planLadderDay([rung], rung.today).actions[0];
    if (action.kind !== "send_message") continue;
    assert.equal(action.companionTask, null, `day ${day} must not raise an office task`);
    assert.equal(action.companionTaskKind, null);
  }
  // Irrigation has a day 15 rung, but the written policy gives it no late fee.
  const irrigationRung = step({ dayPastDue: 15, category: "irrigation", assignee });
  const irrigation = planLadderDay([irrigationRung], irrigationRung.today).actions[0];
  if (irrigation.kind === "send_message") {
    assert.equal(irrigation.companionTask, null, "irrigation day 15 must not ask for a fee");
  }
});

test("without an assignee the customer message STILL goes and the task is reported, not silently dropped", () => {
  const rung = step({ dayPastDue: 15, category: "maintenance", assignee: null });
  const action = planLadderDay([rung], rung.today).actions[0];
  assert.equal(action.kind, "send_message", "an internal gap must never silence the customer rung");
  if (action.kind !== "send_message") return;
  assert.equal(action.companionTask, null);
  assert.deepEqual(action.companionTaskHeldReasons, ["no_assignee"]);
});

// ---------------------------------------------------------------------------
// Day 30 also raises an office step: decide on removing from the schedule.
// The protocol pairs the day 30 TEXT with that alert. Day 30 sends no email,
// so the companion rides on a text-only rung.
// ---------------------------------------------------------------------------
test("day 30 raises the remove-from-schedule step beside its text-only rung", () => {
  const assignee = { userId: "angieUser123", displayName: "Angie", approvalRef: "owner-approved-test" };
  const rung = step({ dayPastDue: 30, category: "maintenance", assignee });
  const action = planLadderDay([rung], rung.today).actions[0];
  assert.equal(action.kind, "send_message");
  if (action.kind !== "send_message") return;
  assert.deepEqual([...action.channels], ["sms"], "day 30 is still text only");
  assert.equal(action.email, null);
  assert.equal(action.companionTaskKind, "day30-remove-from-schedule");
  assert.equal(action.companionTask?.kind, "day30-remove-from-schedule");
});

test("the two companion days are 15 and 30, and nothing else", () => {
  const assignee = { userId: "angieUser123", displayName: "Angie", approvalRef: "owner-approved-test" };
  const seen: number[] = [];
  for (const day of [10, 15, 20, 25, 30]) {
    const rung = step({ dayPastDue: day, category: "maintenance", assignee });
    const action = planLadderDay([rung], rung.today).actions[0];
    if (action.kind === "send_message" && action.companionTask) seen.push(day);
  }
  assert.deepEqual(seen, [15, 30]);
});
