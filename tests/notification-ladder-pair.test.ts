import test from "node:test";
import assert from "node:assert/strict";
import { planLadderStep, type LadderStepInput } from "../lib/notification-ladder-plan";
import { OWNER_DAY10_SMS_BODY } from "../lib/notification-copy-policy";

/** A step that passes every check, so each test can spoil exactly one thing. */
const step = (over: Partial<LadderStepInput> = {}): LadderStepInput => ({
  dayPastDue: 10,
  category: "maintenance",
  scheduledOn: "2026-11-24",
  today: "2026-11-24",
  invoiceId: "Z2lkOi8vSm9iYmVyL0ludm9pY2UvMQ",
  invoiceNumber: "7226",
  balanceMinor: 16000,
  currency: "USD",
  invoiceIssuedOn: "2026-11-03",
  jobberClientId: "client-1",
  homeownerContactId: "contact-1",
  assignee: null,
  holds: [],
  alreadySent: false,
  suspensionEvidence: null,
  ...over,
});

test("a homeowner rung plans ONE message on two channels, same words", () => {
  const action = planLadderStep(step());
  assert.equal(action.kind, "send_message");
  if (action.kind !== "send_message") return;
  assert.deepEqual([...action.channels], ["sms", "email"]);
  assert.equal(action.body, OWNER_DAY10_SMS_BODY);
  assert.equal(action.email?.body, action.body, "the email must carry the text's exact words");
  assert.equal(action.email?.subject, "Invoice #7226 is 10 days past due");
  assert.equal(action.contactId, "contact-1");
});

test("every PAIRED homeowner rung does it: 10, 15, 20 and 25", () => {
  for (const day of [10, 15, 20, 25]) {
    const action = planLadderStep(step({ dayPastDue: day }));
    assert.equal(action.kind, "send_message", `day ${day}`);
    if (action.kind !== "send_message") continue;
    assert.deepEqual([...action.channels], ["sms", "email"], `day ${day}`);
    assert.equal(action.email?.body, action.body, `day ${day} words must match`);
    assert.equal(action.email?.subject, `Invoice #7226 is ${day} days past due`, `day ${day}`);
  }
});

// -------------------------------------------------------------------------
// Day 30 is a TEXT, not a pair. The printed maintenance protocol lists days
// 10, 15, 20 and 25 as "text and email" and day 30 as a text with no email
// beside it. Until 2026-12-22 day 30 sent both, which was the one place the
// ladder spoke more often than the written policy allows.
// -------------------------------------------------------------------------
test("day 30 is a TEXT ONLY rung, and carries no email at all", () => {
  const action = planLadderStep(step({ dayPastDue: 30 }));
  assert.equal(action.kind, "send_message", "day 30 still sends");
  if (action.kind !== "send_message") return;
  assert.deepEqual([...action.channels], ["sms"], "the protocol gives day 30 no email");
  assert.equal(action.email, null, "no email is built, so none can be sent");
  assert.ok(action.body.length > 0, "the text itself is unchanged");
});

test("text-only is day 30 ALONE - no other rung quietly loses its email", () => {
  for (const day of [10, 15, 20, 25]) {
    const action = planLadderStep(step({ dayPastDue: day }));
    if (action.kind !== "send_message") continue;
    assert.ok(action.channels.includes("email"), `day ${day} must still send an email`);
    assert.ok(action.email, `day ${day} must still build its email`);
  }
});

test("an invoice number the subject cannot use holds the whole pair", () => {
  // Not a text with no email: half a pair is not what was approved. The
  // existing invoice_number_missing guard fires first, which is the same answer.
  const action = planLadderStep(step({ invoiceNumber: "   " }));
  assert.equal(action.kind, "hold");
  if (action.kind !== "hold") return;
  assert.ok(action.reasons.includes("invoice_number_missing"), action.reasons.join(","));
});

test("an internal rung is still a task and messages nobody", () => {
  const action = planLadderStep(step({
    dayPastDue: 21,
    assignee: { userId: "u1", locationId: "l1", approvalRef: "owner-approved" } as any,
  }));
  assert.notEqual(action.kind, "send_message", "day 21 must never message the customer");
});

test("day 15 plans a whole pair, and a held day 15 still sends neither half", () => {
  // This test used to prove the opposite: day 15 held because no written policy
  // was configured. The owner removed that requirement on 2026-11-30, so the
  // rung now plans both halves — and the pair rule still governs it.
  const sending = planLadderStep(step({ dayPastDue: 15 }));
  assert.equal(sending.kind, "send_message", "day 15 no longer waits on a policy citation");
  if (sending.kind === "send_message") {
    assert.deepEqual([...sending.channels], ["sms", "email"]);
    assert.equal(sending.email?.body, sending.body, "one message, not two different ones");
    assert.ok(!/has been applied/.test(sending.body), "no fee claim without Jobber's proof");
    assert.equal(sending.assertedCopy, false);
  }

  // What still holds it holds BOTH halves: never a text on its own.
  for (const spoiled of [{ homeownerContactId: null }, { holds: ["contact_opted_out"] }]) {
    const held = planLadderStep(step({ dayPastDue: 15, ...spoiled }));
    assert.equal(held.kind, "hold", JSON.stringify(spoiled));
  }
});

test("an upstream hold still blocks both halves", () => {
  const action = planLadderStep(step({ holds: ["contact_opted_out"] }));
  assert.equal(action.kind, "hold");
  if (action.kind !== "hold") return;
  assert.ok(action.reasons.includes("contact_opted_out"));
});

test("no destination contact means no pair at all", () => {
  for (const contactId of [null, "", "not a valid id!"]) {
    const action = planLadderStep(step({ homeownerContactId: contactId }));
    assert.equal(action.kind, "hold", String(contactId));
    if (action.kind !== "hold") continue;
    assert.ok(action.reasons.includes("no_usable_homeowner_contact"), action.reasons.join(","));
  }
});
