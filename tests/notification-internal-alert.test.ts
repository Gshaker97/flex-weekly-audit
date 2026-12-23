import test from "node:test";
import assert from "node:assert/strict";
import { constructInternalAlert, constructInternalAlertPair } from "../lib/notification-internal-alert";

const OFFICE = {
  contactId: "office-contact-fixture", phone: "+16025550199", email: "angie@example.com",
  displayName: "Angie", approvalRef: "owner-approved-test",
};
const BASE = { kind: "day15-late-fee" as const, recipient: OFFICE, invoiceNumber: "7226",
  balanceMinor: 16_000, currency: "USD", dueOn: "2026-12-22" };

test("the text names the invoice, the amount, the step and that nothing was done", () => {
  const built = constructInternalAlert({ ...BASE, channel: "sms" });
  assert.equal(built.state, "constructed_disabled");
  const text = built.descriptor!.text;
  assert.match(text, /#7226/);
  assert.match(text, /USD 160\.00/);
  assert.match(text, /3% late fee needs adding/);
  assert.match(text, /Nothing has been changed automatically/);
  assert.match(text, /task for this is in Angie's list/);
});

test("the email carries the text's exact words, then the detail", () => {
  const pair = constructInternalAlertPair(BASE);
  const text = pair.sms.descriptor!.text;
  const html = JSON.parse(pair.email.descriptor!.serializedBody).html as string;
  assert.ok(html.startsWith(`<p>${text}</p>`), "the email must open with the text's own words");
  assert.match(pair.email.descriptor!.subject!, /Flexx day 15: invoice #7226 needs the office/);
  assert.match(html, /Day 15 fell on: 2026-12-22/);
});

// The one rule that differs from a customer's pair: a broken half here does NOT
// hold the other. The office's risk is hearing nothing at all.
test("no phone holds ONLY the text - the email still goes", () => {
  const pair = constructInternalAlertPair({ ...BASE, recipient: { ...OFFICE, phone: null } });
  assert.equal(pair.sms.state, "held");
  assert.deepEqual([...pair.sms.reasons], ["office_contact_has_no_phone"]);
  assert.equal(pair.email.state, "constructed_disabled", "the email is unaffected");
});

test("no email holds ONLY the email - the text still goes", () => {
  const pair = constructInternalAlertPair({ ...BASE, recipient: { ...OFFICE, email: null } });
  assert.equal(pair.email.state, "held");
  assert.equal(pair.sms.state, "constructed_disabled");
});

test("a number that is not E.164 holds rather than being guessed at", () => {
  for (const phone of ["6025550199", "(602) 555-0199", "+1 602 555 0199"]) {
    const built = constructInternalAlert({ ...BASE, channel: "sms", recipient: { ...OFFICE, phone } });
    assert.equal(built.state, "held", phone);
    assert.deepEqual([...built.reasons], ["office_phone_not_e164"], phone);
  }
});

test("every step has its own words, and each names its own day", () => {
  const seen = new Set<string>();
  for (const [kind, day] of [["day15-late-fee", 15], ["day21-call", 21],
    ["day30-remove-from-schedule", 30], ["day35-collections", 35]] as const) {
    const pair = constructInternalAlertPair({ ...BASE, kind });
    const text = pair.sms.descriptor!.text;
    assert.ok(!seen.has(text), `${kind} must not reuse another step's words`);
    seen.add(text);
    assert.match(text, new RegExp(`is ${day} days past due`));
    assert.match(pair.email.descriptor!.subject!, new RegExp(`day ${day}:`));
  }
  assert.equal(seen.size, 4);
});

test("an unapproved or unnamed recipient is refused on both halves", () => {
  for (const over of [{ approvalRef: "" }, { displayName: "  " }, { contactId: "x" }]) {
    const pair = constructInternalAlertPair({ ...BASE, recipient: { ...OFFICE, ...over } });
    assert.equal(pair.sms.state, "held", JSON.stringify(over));
    assert.equal(pair.email.state, "held", JSON.stringify(over));
  }
});

test("nothing is built that could be mistaken for a send", () => {
  const built = constructInternalAlert({ ...BASE, channel: "sms" });
  assert.equal(built.state, "constructed_disabled", "never a 'sent' state");
  assert.equal(built.descriptor!.method, "POST");
  assert.equal(built.descriptor!.url, "https://services.leadconnectorhq.com/conversations/messages");
});
