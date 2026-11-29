/**
 * The catch-up owns the tail PAST the ladder, and never messages an invoice
 * twice. These are source tests: the subject is an entrypoint script, and the
 * thing worth proving is that the guards are in the file that runs, in a form
 * that cannot quietly drift from the ladder's own rung table.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  LADDER_CUSTOMER_MESSAGE_DAYS, LADDER_INTERNAL_TASK_DAYS,
} from "../lib/notification-ladder-sender-policy";

/** Comments are not code. A promise in a doc comment must not satisfy a guard. */
function codeOf(path: string): string {
  return readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}
const SCRIPT = codeOf("scripts/catchup-run.ts");

test("the comment stripper really strips, so the guards below mean something", () => {
  assert.ok(!codeOf("scripts/catchup-run.ts").includes("THREE PHASES"));
  assert.ok(SCRIPT.includes("async function main"));
});

test("the boundary is the ladder's own last rung, not a number typed twice", () => {
  const lastRung = Math.max(...LADDER_CUSTOMER_MESSAGE_DAYS, ...LADDER_INTERNAL_TASK_DAYS);
  assert.equal(lastRung, 35);
  assert.ok(SCRIPT.includes(`const LADDER_LAST_RUNG_DAY = ${lastRung}`),
    `the script must take its boundary from day ${lastRung}`);
});

test("it takes only what is past the last rung, and leaves the ladder's own alone", () => {
  assert.ok(SCRIPT.includes("dayPastDue(row) > LADDER_LAST_RUNG_DAY"));
  // The old rule took everything from day 1, which is the ladder's territory.
  assert.ok(!SCRIPT.includes("dayNumber(row.dueOn) >= 1"));
});

test("the cutoff still decides the candidate set", () => {
  assert.ok(SCRIPT.includes("issuedAt: { gte: COLLECTIONS_SINCE }"));
});

test("an invoice with an accepted message is dropped, whatever day it has reached", () => {
  assert.ok(SCRIPT.includes("acceptedByInvoice"));
  assert.ok(/state: "accepted"/.test(SCRIPT), "it must read accepted rows");
  assert.ok(SCRIPT.includes("already messaged"), "and say so when it drops one");
  // Dropped per invoice, inside the kept filter, not per customer.
  assert.ok(/acceptedByInvoice\.get\(row\.jobberInvoiceId\)/.test(SCRIPT));
});

test("'accepted' is the only state that counts as a message someone received", () => {
  for (const notAMessage of ['state: "pending"', 'state: "unknown"', 'state: "failed"']) {
    assert.ok(!SCRIPT.includes(notAMessage), `${notAMessage} is not a delivered message`);
  }
});

test("the owner's two named exclusions are still there", () => {
  assert.ok(SCRIPT.includes('const EXCLUDED_NAMES = ["Paula Rose", "Sherrie Woods"]'));
});

test("#6830 is no longer excluded, and the mechanism survives for the next one", () => {
  assert.ok(!SCRIPT.includes('"6830"'), "the paid-label reason for excluding it is fixed");
  assert.ok(SCRIPT.includes("const EXCLUDED_INVOICES"), "the list itself stays");
  assert.ok(SCRIPT.includes("EXCLUDED_INVOICES.includes(String(row.invoiceNumber))"));
});

test("sending still needs a manifest and its hash; the scope change did not loosen that", () => {
  assert.ok(SCRIPT.includes("approveCatchupManifest"));
  assert.ok(SCRIPT.includes("--approve") && SCRIPT.includes("--manifest"));
});

test("it still refuses to refresh the Jobber token", () => {
  assert.ok(SCRIPT.includes("headroomMinutes < 2"));
  assert.ok(!SCRIPT.includes("getValidAccessToken"));
});

test("no destination is printed: no phone, no email address", () => {
  assert.ok(!/console\.log[^\n]*\.phone\b/.test(SCRIPT));
  assert.ok(!/console\.log[^\n]*recipient\.email/.test(SCRIPT));
});
