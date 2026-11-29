/**
 * The owner's ladder wording, approved 2026-11-29.
 *
 * Two things are proved here. First, that each rung's words are EXACTLY what
 * the owner gave, character for character, so a later edit shows up as a failing
 * test rather than as a different text message. Second, that the asserted
 * wording is only ever sent with evidence behind it — because four of these five
 * texts state a fact about the customer's account.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  OWNER_DAY10_BODY, OWNER_DAY15_ASSERTED_BODY, OWNER_DAY20_ASSERTED_BODY,
  OWNER_DAY25_ASSERTED_BODY, OWNER_DAY30_ASSERTED_BODY, OWNER_LADDER_BODIES,
  LADDER_OFFICE_LINE, OWNER_COPY_APPROVED_ON, chooseLadderBody,
} from "../lib/ladder-owner-copy";
import {
  bodyAssertsASuspension, bodyAssertsLateFeesApplied, bodyStatesCollectionsAsCertain,
  ladderCopyClaims, LADDER_SMS_BODIES, DAY30_SMS_BODY_UNVERIFIED,
} from "../lib/notification-ladder-copy";
import {
  PROPOSED_DAY15_SMS_FEE_WARNING_BODY, type Day15FeeEvidence,
} from "../lib/notification-day15-pilot";
import { permitsUnknownCurrency } from "../lib/notification-copy-policy";
import { ladderMilestone } from "../lib/invoice-reminder-clock";
import {
  LADDER_CUSTOMER_MESSAGE_DAYS, LADDER_INTERNAL_TASK_DAYS, ladderDelivery,
} from "../lib/notification-ladder-sender-policy";
import { createHash } from "node:crypto";

const OFFICE = "If you have any questions or concerns please reach out to our office at 602-329-7865.";
const INVOICE = "Z2lkOi8vSm9iYmVyL0ludm9pY2UvMQ==";
const CLIENT = "Z2lkOi8vSm9iYmVyL0NsaWVudC8x";

const facts = (over: Partial<Parameters<typeof chooseLadderBody>[1]> = {}) => ({
  invoiceId: INVOICE, jobberClientId: CLIENT, feeEvidence: null, suspensionEvidence: null, ...over,
});
const feeProof = (over: Partial<Day15FeeEvidence> = {}): Day15FeeEvidence => ({
  source: "jobber-invoice-line-item", invoiceId: INVOICE, lineItemName: "Late Fee",
  feeMinor: 297, baseMinor: 9900, observedAt: "2026-11-29T00:00:00.000Z",
  evidenceRef: "jobber:invoice:lineItems", ...over,
});
const suspensionProof = () => ({
  source: "operator-recorded-suspension" as const, jobberClientId: CLIENT,
  suspendedOn: "2026-11-20", observedAt: "2026-11-29T00:00:00.000Z",
  evidenceRef: "office-record",
});

// ---------------------------------------------------------------- exact words

test("the office line is exactly as instructed, and every rung ends with it", () => {
  assert.equal(LADDER_OFFICE_LINE, OFFICE);
  for (const [day, body] of Object.entries(OWNER_LADDER_BODIES)) {
    assert.ok(body.endsWith(OFFICE), `day ${day} must end with the office line`);
  }
});

test("day 10 is the owner's text, word for word", () => {
  assert.equal(OWNER_DAY10_BODY,
    "This is a friendly reminder your invoice is 10 days past due. We kindly ask this invoice be "
    + `paid as soon as possible to avoid any late fees. ${OFFICE}`);
});

test("day 15 is the owner's text, word for word", () => {
  assert.equal(OWNER_DAY15_ASSERTED_BODY,
    "This is your reminder that your invoice is past due. A late fee of 3% has been applied and we "
    + `kindly ask this invoice be paid before incurring any additional late fees. ${OFFICE}`);
});

test("day 20 and day 25 are the owner's text, differing only in the number", () => {
  assert.equal(OWNER_DAY20_ASSERTED_BODY,
    "This is a reminder that your invoice is 20 days past due. This invoice will continue to incur "
    + "late fees every 15 days and may result in the temporary suspension of services until payment "
    + `is received. ${OFFICE}`);
  assert.equal(OWNER_DAY25_ASSERTED_BODY, OWNER_DAY20_ASSERTED_BODY.replace("20 days", "25 days"));
});

test("day 30 is the owner's text, word for word, keeping 'maintenance'", () => {
  assert.equal(OWNER_DAY30_ASSERTED_BODY,
    "This is your final reminder that your invoice is 30 days past due. Your maintenance services "
    + "have been temporarily suspended until payment is received. If payment is not received after "
    + `35 days of the invoice due date, the invoice will be sent to collections. ${OFFICE}`);
  // 'maintenance' is correct only because irrigation never reaches day 30.
  assert.equal(ladderMilestone("irrigation", 30), null);
});

test("no rung's words carry a placeholder or an amount to render", () => {
  for (const [day, body] of Object.entries(OWNER_LADDER_BODIES)) {
    assert.ok(!/[{}]/.test(body), `day ${day} must have nothing to render`);
    assert.ok(!/\$\d/.test(body), `day ${day} must name no amount`);
  }
});

test("the approval date is recorded", () => {
  assert.equal(OWNER_COPY_APPROVED_ON, "2026-11-29");
});

// -------------------------------------------------- the asserted ones assert

test("four of the five really do assert a fact, so gating them means something", () => {
  assert.ok(bodyAssertsLateFeesApplied(OWNER_DAY15_ASSERTED_BODY));
  assert.ok(bodyAssertsLateFeesApplied(OWNER_DAY20_ASSERTED_BODY));
  assert.ok(bodyAssertsLateFeesApplied(OWNER_DAY25_ASSERTED_BODY));
  assert.ok(bodyAssertsASuspension(OWNER_DAY30_ASSERTED_BODY));
  assert.ok(bodyStatesCollectionsAsCertain(OWNER_DAY30_ASSERTED_BODY));
});

test("day 10 asserts nothing at all", () => {
  assert.deepEqual(ladderCopyClaims(OWNER_DAY10_BODY), []);
  assert.ok(!bodyAssertsLateFeesApplied(OWNER_DAY10_BODY));
  assert.ok(!bodyAssertsASuspension(OWNER_DAY10_BODY));
});

// ------------------------------------------------------- the choice by evidence

test("day 10 always sends the owner's words", () => {
  const c = chooseLadderBody(10, facts())!;
  assert.equal(c.body, OWNER_DAY10_BODY);
  assert.equal(c.asserted, true);
  assert.equal(c.heldReason, null);
  assert.equal(c.valid, true);
});

test("day 15 with no fee in Jobber warns, and says why the assertion was held", () => {
  const c = chooseLadderBody(15, facts())!;
  assert.equal(c.body, PROPOSED_DAY15_SMS_FEE_WARNING_BODY);
  assert.equal(c.asserted, false);
  assert.equal(c.heldReason, "no_late_fee_on_this_invoice_in_jobber");
  assert.equal(c.valid, true);
  assert.ok(!bodyAssertsLateFeesApplied(c.body), "a warning must not claim a fee");
});

test("day 15 WITH Jobber's 3% proof sends the owner's asserted words", () => {
  const c = chooseLadderBody(15, facts({ feeEvidence: feeProof() }))!;
  assert.equal(c.body, OWNER_DAY15_ASSERTED_BODY);
  assert.equal(c.asserted, true);
  assert.equal(c.heldReason, null);
  assert.equal(c.valid, true);
});

test("day 20 and 25 hold the assertion without a fee, and send it with one", () => {
  for (const day of [20, 25] as const) {
    const without = chooseLadderBody(day, facts())!;
    assert.equal(without.body, LADDER_SMS_BODIES[day]);
    assert.equal(without.asserted, false);
    assert.equal(without.heldReason, "no_late_fee_on_this_invoice_in_jobber");
    assert.equal(without.valid, true);

    const withFee = chooseLadderBody(day, facts({ feeEvidence: feeProof() }))!;
    assert.equal(withFee.body, OWNER_LADDER_BODIES[day]);
    assert.equal(withFee.asserted, true);
    assert.equal(withFee.valid, true);
  }
});

test("day 30 holds the suspension claim without proof, and sends it with proof", () => {
  const without = chooseLadderBody(30, facts())!;
  assert.equal(without.body, DAY30_SMS_BODY_UNVERIFIED);
  assert.equal(without.asserted, false);
  assert.equal(without.heldReason, "no_suspension_on_record_for_this_customer");
  assert.equal(without.valid, true);
  assert.ok(!bodyAssertsASuspension(without.body));

  const withProof = chooseLadderBody(30, facts({ suspensionEvidence: suspensionProof() }))!;
  assert.equal(withProof.body, OWNER_DAY30_ASSERTED_BODY);
  assert.equal(withProof.asserted, true);
  assert.equal(withProof.valid, true);
});

test("a fee proved on a DIFFERENT invoice unlocks nothing", () => {
  const wrong = feeProof({ invoiceId: "Z2lkOi8vSm9iYmVyL0ludm9pY2UvOTk5" });
  for (const day of [15, 20, 25] as const) {
    const c = chooseLadderBody(day, facts({ feeEvidence: wrong }))!;
    assert.equal(c.asserted, false, `day ${day} must not assert on another invoice's fee`);
  }
});

test("a fee that is not 3% unlocks nothing", () => {
  const notThreePercent = feeProof({ feeMinor: 500, baseMinor: 9900 });
  const c = chooseLadderBody(15, facts({ feeEvidence: notThreePercent }))!;
  assert.equal(c.asserted, false);
});

test("a suspension recorded for a DIFFERENT customer unlocks nothing", () => {
  const c = chooseLadderBody(30, facts({
    suspensionEvidence: { ...suspensionProof(), jobberClientId: "Z2lkOi8vSm9iYmVyL0NsaWVudC85OQ==" },
  }))!;
  assert.equal(c.asserted, false);
});

test("there is no flag that can promote an asserted body without evidence", () => {
  const source = __filename.replace(/tests\/.*$/, "lib/ladder-owner-copy.ts");
  const code = require("node:fs").readFileSync(source, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");
  assert.ok(!/process\.env/.test(code), "no environment variable may assert a fee");
  assert.ok(!/force|override|assume/i.test(code), "no bypass may exist");
});

test("a rung with no pinned copy returns null rather than inventing words", () => {
  for (const day of [1, 5, 21, 35, 40, 80]) {
    assert.equal(chooseLadderBody(day, facts()), null, `day ${day} has no customer copy`);
  }
});

// ------------------------------------------------------- the shape of the ladder

test("irrigation gets day 10 and 15 only, and day 21 stays an internal call", () => {
  const customerRungs = [10, 15, 20, 25, 30]
    .filter(day => ladderMilestone("irrigation", day)?.audience === "homeowner");
  assert.deepEqual(customerRungs, [10, 15]);
  assert.equal(ladderMilestone("irrigation", 21)?.audience, "internal");
  assert.equal(ladderDelivery(21), "internal_task");
});

test("past day 35 nothing texts anyone: collections is the end of the ladder", () => {
  assert.equal(Math.max(...LADDER_CUSTOMER_MESSAGE_DAYS), 30);
  assert.equal(Math.max(...LADDER_CUSTOMER_MESSAGE_DAYS, ...LADDER_INTERNAL_TASK_DAYS), 35);
  for (const day of [36, 40, 50, 80, 200]) {
    assert.equal(ladderDelivery(day), null, `day ${day} must be no rung at all`);
    assert.equal(chooseLadderBody(day, facts()), null, `day ${day} must have no words`);
  }
});

test("the owner's day 10 text is permitted to name no amount", () => {
  const digest = createHash("sha256").update(OWNER_DAY10_BODY, "utf8").digest("hex");
  assert.ok(permitsUnknownCurrency({
    dayPastDue: 10, audience: "homeowner", channel: "sms", bodyDigest: digest, claimedFacts: [],
  } as never), "day 10 would otherwise be held by the currency gate");
});

test("nothing else is permitted to name no amount", () => {
  for (const body of [OWNER_DAY15_ASSERTED_BODY, OWNER_DAY30_ASSERTED_BODY]) {
    const digest = createHash("sha256").update(body, "utf8").digest("hex");
    assert.ok(!permitsUnknownCurrency({
      dayPastDue: 15, audience: "homeowner", channel: "sms", bodyDigest: digest, claimedFacts: [],
    } as never));
  }
});
