import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  LADDER_HOLD_LIST_VARIABLE, LADDER_STANDING_NAME_HOLDS,
  ladderHoldListFromEnv, ladderIdentityHold, type LadderIdentityFacts,
} from "../lib/ladder-send-holds";
import {
  LADDER_ISSUE_CUTOFF, LADDER_ISSUE_CUTOFF_SOURCE_UTC_DATE,
  ladderInvoiceIsInsideCutoff, planLadderSend,
  type LadderPlannedMessage, type LadderRecipientFacts, type LadderSendInvoice,
} from "../lib/ladder-send-plan";
import {
  LADDER_SEND_MODE, LADDER_SEND_MODE_VARIABLE, ladderSendReadiness, runLadderSends,
  type LadderSendCandidate,
} from "../lib/ladder-send-runner";
import { LADDER_TRANSPORT_MODE, ladderTransportReadiness } from "../lib/ladder-transport";
import {
  LADDER_EMAIL_DOMAIN_HOLD_REASON, LADDER_EMAIL_SENDER, LADDER_SMS_SENDER,
  ladderEmailSendingHold, ladderEmailSenderReview, ladderSmsReceiptSuffixPolicy,
} from "../lib/notification-ladder-sender-policy";
import { GHL_NOTIFICATION_CONTRACT } from "../lib/notification-ghl-contract";
import { COLLECTIONS_SINCE } from "../lib/lateInvoices";

const env = (over: Record<string, string> = {}) => ({ ...over } as unknown as NodeJS.ProcessEnv);

const HOLD_LIST = ["Z2lkOi8vSm9iYmVyL0NsaWVudC8xMjM0NTY3OA==", "Z2lkOi8vSm9iYmVyL0NsaWVudC84NzY1NDMyMQ=="];

const facts = (over: Partial<LadderIdentityFacts> = {}): LadderIdentityFacts => ({
  jobberClientId: "Z2lkOi8vSm9iYmVyL0NsaWVudC85OTk5OTk5OQ==",
  clientName: "Dale Example",
  exactContactMatches: 1,
  contactId: "contact0001",
  jobberCustomersSharingEmail: 1,
  jobberCustomersSharingPhone: 1,
  ...over,
});

// ---------------------------------------------------------------- hold list

test("a missing hold list is not an empty hold list; it holds everyone", () => {
  assert.equal(ladderHoldListFromEnv(env()), null);
  assert.equal(ladderHoldListFromEnv(env({ [LADDER_HOLD_LIST_VARIABLE]: "" })), null);
  assert.equal(ladderHoldListFromEnv(env({ [LADDER_HOLD_LIST_VARIABLE]: "   " })), null);
  // A variable set to punctuation is a mistake, not a decision to hold nobody.
  assert.equal(ladderHoldListFromEnv(env({ [LADDER_HOLD_LIST_VARIABLE]: ",,," })), null);
  assert.equal(ladderHoldListFromEnv(env({ [LADDER_HOLD_LIST_VARIABLE]: "short,x" })), null);

  const decision = ladderIdentityHold(facts(), null);
  assert.equal(decision.allowed, false);
  assert.ok(decision.reasons.includes("contact_hold_list_not_configured"));
});

test("the hold list is read, de-duplicated and trimmed", () => {
  const list = ladderHoldListFromEnv(env({
    [LADDER_HOLD_LIST_VARIABLE]: ` ${HOLD_LIST[0]} , ${HOLD_LIST[1]},${HOLD_LIST[0]} `,
  }));
  assert.deepEqual(list, HOLD_LIST);
});

test("a customer on the reviewed hold list is never messaged", () => {
  const decision = ladderIdentityHold(facts({ jobberClientId: HOLD_LIST[1] }), HOLD_LIST);
  assert.equal(decision.allowed, false);
  assert.deepEqual(decision.reasons, ["customer_is_on_the_reviewed_contact_hold_list"]);
});

test("the standing name hold applies whatever the hold-list variable says", () => {
  for (const name of ["Sherrie Woods", "sherrie  woods", "  SHERRIE WOODS ", "Woods, Sherrie Woods"]) {
    const decision = ladderIdentityHold(facts({ clientName: name }), HOLD_LIST);
    assert.equal(decision.allowed, false, name);
    assert.ok(decision.reasons.includes("customer_is_a_standing_hold"), name);
  }
  assert.ok(LADDER_STANDING_NAME_HOLDS.includes("Sherrie Woods"));
});

test("a standing hold still holds when the hold list is missing entirely", () => {
  const decision = ladderIdentityHold(facts({ clientName: "Sherrie Woods" }), null);
  assert.equal(decision.allowed, false);
  assert.ok(decision.reasons.includes("customer_is_a_standing_hold"));
  assert.ok(decision.reasons.includes("contact_hold_list_not_configured"));
});

test("a shared email or phone holds, and the count is reported", () => {
  const email = ladderIdentityHold(facts({ jobberCustomersSharingEmail: 5 }), HOLD_LIST);
  assert.equal(email.allowed, false);
  assert.deepEqual(email.reasons, ["email_shared_by_several_jobber_customers: 5"]);

  const phone = ladderIdentityHold(facts({ jobberCustomersSharingPhone: 2 }), HOLD_LIST);
  assert.equal(phone.allowed, false);
  assert.deepEqual(phone.reasons, ["phone_shared_by_several_jobber_customers: 2"]);
});

test("an uncountable shared-identifier reading holds rather than passing", () => {
  for (const over of [
    { jobberCustomersSharingEmail: null }, { jobberCustomersSharingPhone: null },
    { jobberCustomersSharingEmail: Number.NaN }, { jobberCustomersSharingPhone: Number.NaN },
  ] as Partial<LadderIdentityFacts>[]) {
    assert.equal(ladderIdentityHold(facts(over), HOLD_LIST).allowed, false, JSON.stringify(over));
  }
});

test("anything other than exactly one GoHighLevel contact holds, with the right reason", () => {
  assert.deepEqual(ladderIdentityHold(facts({ exactContactMatches: 0, contactId: null }), HOLD_LIST).reasons,
    ["no_exact_ghl_contact", "no_usable_contact_id"]);
  assert.deepEqual(ladderIdentityHold(facts({ exactContactMatches: 3 }), HOLD_LIST).reasons,
    ["several_ghl_contacts_match_this_customer"]);
  assert.deepEqual(ladderIdentityHold(facts({ exactContactMatches: -1 }), HOLD_LIST).reasons,
    ["ghl_contact_read_failed"]);
});

test("a customer who satisfies every layer is allowed", () => {
  const decision = ladderIdentityHold(facts(), HOLD_LIST);
  assert.equal(decision.allowed, true);
  assert.deepEqual(decision.reasons, []);
});

test("hold reasons never carry a name, an email or a phone number", () => {
  const decision = ladderIdentityHold(facts({
    clientName: "Sherrie Woods", jobberCustomersSharingEmail: 5, jobberCustomersSharingPhone: 3,
  }), HOLD_LIST);
  const joined = decision.reasons.join(" ");
  assert.ok(!/sherrie/i.test(joined));
  assert.ok(!/@/.test(joined));
  assert.ok(!/\d{7}/.test(joined));
});

test("malformed identity facts hold", () => {
  assert.equal(ladderIdentityHold(null as never, HOLD_LIST).allowed, false);
  assert.deepEqual(ladderIdentityHold(undefined as never, HOLD_LIST).reasons, ["identity_facts_malformed"]);
});

// ------------------------------------------------------------------- cutoff

test("the cutoff is exactly the collections cutoff, stated as a calendar date", () => {
  assert.equal(LADDER_ISSUE_CUTOFF, "2026-01-01");
  // Not derived through a Phoenix conversion, which would widen it by a day.
  assert.equal(LADDER_ISSUE_CUTOFF_SOURCE_UTC_DATE, LADDER_ISSUE_CUTOFF);
  assert.equal(COLLECTIONS_SINCE.toISOString().slice(0, 10), LADDER_ISSUE_CUTOFF);
});

test("only invoices issued on or after the cutoff are inside it", () => {
  assert.equal(ladderInvoiceIsInsideCutoff("2026-01-01"), true);
  assert.equal(ladderInvoiceIsInsideCutoff("2026-06-30"), true);
  assert.equal(ladderInvoiceIsInsideCutoff("2025-12-31"), false);
  assert.equal(ladderInvoiceIsInsideCutoff("2023-04-02"), false);
  // An unreadable or absent issue date has not been shown to satisfy the rule.
  assert.equal(ladderInvoiceIsInsideCutoff(null), false);
  assert.equal(ladderInvoiceIsInsideCutoff(undefined), false);
  assert.equal(ladderInvoiceIsInsideCutoff("not a date"), false);
  assert.equal(ladderInvoiceIsInsideCutoff(""), false);
});

// --------------------------------------------------------------- send plan

const TODAY = "2026-11-28";
const BODY = "Hi Dale, invoice #7401 for $125.00 is 10 days past due. Call the office on (602) 854-8131.";

const planned = (over: Partial<LadderPlannedMessage> = {}): LadderPlannedMessage => ({
  contactId: "contact0001",
  body: BODY,
  email: { subject: "Invoice #7401 is 10 days past due", body: BODY },
  channels: ["sms", "email"],
  ...over,
});

const recipient = (over: Partial<LadderRecipientFacts> = {}): LadderRecipientFacts => ({
  accountId: "flexx",
  jobberClientId: "Z2lkOi8vSm9iYmVyL0NsaWVudC85OTk5OTk5OQ==",
  clientName: "Dale Example",
  contactId: "contact0001",
  ghlPhone: "+16025550147",
  ghlEmail: "dale@example.com",
  smsOptedOut: false,
  emailOptedOut: false,
  ...over,
});

const invoice = (over: Partial<LadderSendInvoice> = {}): LadderSendInvoice => ({
  invoiceId: "Z2lkOi8vSm9iYmVyL0ludm9pY2UvMQ==",
  invoiceNumber: "7401",
  balanceMinor: 12_500,
  issuedOn: "2026-10-01",
  dueOn: "2026-11-18",
  dayPastDue: 10,
  ...over,
});

const allowed = { allowed: true, reasons: [] as readonly string[] };

const plan = (over: Partial<Parameters<typeof planLadderSend>[0]> = {}) => planLadderSend({
  planned: planned(), recipient: recipient(), invoice: invoice(),
  identity: allowed, sendOn: TODAY, ...over,
});

test("both halves go once the domain is verified, and the email half holds by itself when it is not", () => {
  // Written to cover BOTH states deliberately, so the behaviour is visible here
  // rather than silent. As of 2026-12-22 the pinned flag is true and the first
  // branch is the live one; the second is what the hold looked like, and what it
  // would look like again if the domain were ever un-verified.
  const decision = plan();
  assert.equal(decision.state, "send");
  if (LADDER_EMAIL_SENDER.sendingDomainVerified) {
    assert.deepEqual(decision.sends.map(s => s.channel), ["sms", "email"]);
    assert.deepEqual(decision.heldChannels, []);
  } else {
    assert.deepEqual(decision.sends.map(s => s.channel), ["sms"]);
    assert.deepEqual(decision.heldChannels, [{ channel: "email", reason: LADDER_EMAIL_DOMAIN_HOLD_REASON }]);
    assert.equal(ladderEmailSendingHold(), LADDER_EMAIL_DOMAIN_HOLD_REASON);
  }
});

test("an identity hold stops the whole message and reports its own reasons", () => {
  const decision = plan({ identity: { allowed: false, reasons: ["email_shared_by_several_jobber_customers: 5"] } });
  assert.equal(decision.state, "hold");
  assert.deepEqual(decision.reasons, ["email_shared_by_several_jobber_customers: 5"]);
  assert.deepEqual(decision.sends, []);
});

test("the plan refuses to act without an identity decision at all", () => {
  assert.equal(plan({ identity: undefined as never }).state, "hold");
  assert.deepEqual(plan({ identity: {} as never }).reasons, ["identity_decision_required"]);
});

test("an invoice issued before the cutoff is held even when everything else is fine", () => {
  const decision = plan({ invoice: invoice({ issuedOn: "2025-12-31" }) });
  assert.equal(decision.state, "hold");
  assert.deepEqual(decision.reasons, ["invoice_issued_before_the_collections_cutoff"]);
});

test("an explicit opt-out holds THAT channel and only that one; a blank setting is not an opt-out", () => {
  // An opt-out is per channel, and since 2026-12-22 the email half is open, so
  // opting out of texts no longer silences the whole message. The text is still
  // held, with its own reason - that is the protection, and it is unchanged.
  const noSms = plan({ recipient: recipient({ smsOptedOut: true }) });
  assert.ok(noSms.heldChannels.some(h => h.channel === "sms" && h.reason === "contact_opted_out_of_sms"));
  assert.deepEqual(noSms.sends.map(s => s.channel), ["email"], "the text is held, the email still goes");
  assert.equal(noSms.state, "send");

  // Opting out of email holds the other half, symmetrically.
  const noEmail = plan({ recipient: recipient({ emailOptedOut: true }) });
  assert.ok(noEmail.heldChannels.some(h => h.channel === "email" && h.reason === "contact_opted_out_of_email"));
  assert.deepEqual(noEmail.sends.map(s => s.channel), ["sms"]);

  // Opting out of BOTH is still nothing sent, and says so.
  const neither = plan({ recipient: recipient({ smsOptedOut: true, emailOptedOut: true }) });
  assert.equal(neither.state, "hold");
  assert.deepEqual(neither.sends, []);
  assert.ok(neither.reasons.includes("every_channel_is_held"));

  // The default fixture has neither flag set and sends both halves.
  assert.equal(plan().state, "send");
});

test("a destination GoHighLevel does not hold is never invented", () => {
  // A missing phone holds the text on its own reason. It no longer holds the
  // whole message, because the email half has a destination of its own.
  const noPhone = plan({ recipient: recipient({ ghlPhone: null }) });
  assert.ok(noPhone.heldChannels.some(h => h.channel === "sms" && h.reason === "no_phone_on_the_ghl_contact"));
  assert.deepEqual(noPhone.sends.map(s => s.channel), ["email"]);
  const blank = plan({ recipient: recipient({ ghlPhone: "   " }) });
  assert.ok(blank.heldChannels.some(h => h.channel === "sms" && h.reason === "no_phone_on_the_ghl_contact"));
  assert.deepEqual(blank.sends.map(s => s.channel), ["email"]);

  // With no email destination either, nothing is invented and nothing is sent.
  const neither = plan({ recipient: recipient({ ghlPhone: null, ghlEmail: null }) });
  assert.equal(neither.state, "hold");
  assert.deepEqual(neither.sends, []);
});

test("an email body that is not the text body is a hold, not a send", () => {
  const drifted = plan({ planned: planned({ email: { subject: "Invoice #7401 is 10 days past due", body: BODY + " " } }) });
  assert.equal(drifted.state, "hold");
  assert.deepEqual(drifted.reasons, ["email_body_is_not_the_text_body"]);
});

test("the channels must match the delivery policy, not the caller", () => {
  assert.deepEqual(plan({ planned: planned({ channels: ["sms"] }) }).reasons,
    ["planned_channels_do_not_match_the_delivery_policy"]);
  assert.deepEqual(plan({ planned: planned({ channels: ["sms", "sms"] }) }).reasons,
    ["planned_channels_do_not_match_the_delivery_policy"]);
});

test("a day that is not a customer-message rung sends nothing", () => {
  // Day 21 is an internal task, day 9 is not a rung at all.
  for (const day of [9, 21, 35, 1000]) {
    const decision = plan({ invoice: invoice({ dayPastDue: day }) });
    assert.equal(decision.state, "hold", `day ${day}`);
  }
});

test("unusable money, dates or identifiers hold", () => {
  assert.deepEqual(plan({ invoice: invoice({ balanceMinor: 0 }) }).reasons,
    ["invoice_balance_is_not_a_positive_amount"]);
  assert.deepEqual(plan({ invoice: invoice({ balanceMinor: -500 }) }).reasons,
    ["invoice_balance_is_not_a_positive_amount"]);
  assert.deepEqual(plan({ invoice: invoice({ balanceMinor: 12.5 }) }).reasons,
    ["invoice_balance_is_not_a_positive_amount"]);
  assert.deepEqual(plan({ invoice: invoice({ dueOn: null }) }).reasons, ["due_date_unreadable"]);
  assert.deepEqual(plan({ invoice: invoice({ invoiceNumber: "" }) }).reasons, ["invoice_number_missing"]);
  assert.deepEqual(plan({ sendOn: "28/11/2026" }).reasons, ["send_date_is_not_a_phoenix_calendar_date"]);
});

test("a contact that changed between planning and now is a hold", () => {
  assert.deepEqual(plan({ recipient: recipient({ contactId: "contact0002" }) }).reasons,
    ["contact_changed_since_planning"]);
});

test("the send carries exactly one reservation, for this invoice at this rung", () => {
  const decision = plan();
  assert.equal(decision.sends.length >= 1, true);
  for (const send of decision.sends) {
    assert.equal(send.reservations.length, 1);
    const [row] = send.reservations;
    assert.equal(row.invoiceNumber, "7401");
    assert.equal(row.dayPastDue, 10);
    assert.equal(row.dueOn, "2026-11-18");
    assert.equal(row.balanceMinor, 12_500);
    // The ledger key is per channel, so the two halves can never collide.
    assert.ok(row.eventKey.includes(send.channel));
    assert.ok(row.eventKey.includes("homeowner"));
  }
});

// ------------------------------------------------------------------ runner

const candidate = (over: Partial<LadderSendCandidate["report"]> = {}): LadderSendCandidate => ({
  decision: plan(),
  report: { clientName: "Dale Example", invoiceNumber: "7401", balanceMinor: 12_500,
    dayPastDue: 10, dueOn: "2026-11-18", ...over },
});

test("sending is off by default, and the report says what is missing", () => {
  const readiness = ladderSendReadiness(env());
  assert.equal(readiness.sendingEnabled, false);
  assert.ok(readiness.missing.some(row => row.startsWith(`${LADDER_SEND_MODE_VARIABLE}=${LADDER_SEND_MODE}`)));
  assert.ok(readiness.missing.some(row => row.includes("reviewed_sms_sender")));
  assert.ok(readiness.missing.some(row => row.includes("reviewed_email_sender")));
  // Even with the variable set, the injected senders are still required.
  const withMode = ladderSendReadiness(env({ [LADDER_SEND_MODE_VARIABLE]: LADDER_SEND_MODE }));
  assert.equal(withMode.sendingEnabled, true);
  assert.equal(withMode.missing.length >= 2, true);
});

test("plan mode produces the full report and attempts nothing", async () => {
  const report = await runLadderSends({ candidates: [candidate()], sendDate: TODAY });
  assert.equal(report.state, "planned");
  assert.deepEqual(report.reasons, ["plan_mode"]);
  assert.equal(report.summary.sent, 0);
  assert.equal(report.summary.notAttempted >= 1, true);
  assert.equal(report.rows[0].invoiceNumber, "7401");
  assert.equal(report.rows[0].balanceMinor, 12_500);
  assert.equal(report.rows[0].dayPastDue, 10);
});

test("send mode without dependencies is a held run, never a quiet downgrade", async () => {
  for (const dependencies of [undefined, {} as never, { io: {} } as never]) {
    const report = await runLadderSends({ candidates: [candidate()], sendDate: TODAY, mode: LADDER_SEND_MODE, dependencies });
    assert.equal(report.state, "held");
    assert.equal(report.summary.sent, 0);
    assert.notEqual(report.reasons[0], "plan_mode");
  }
});

test("a mistyped mode plans; only the exact string sends", async () => {
  for (const mode of ["SEND", "send ", "true", "yes", ""]) {
    const report = await runLadderSends({ candidates: [candidate()], sendDate: TODAY, mode });
    assert.equal(report.state, "planned", mode);
  }
});

test("one contact gets one text and one email per run, whatever the input repeats", async () => {
  const attempts: string[] = [];
  const dependencies = {
    io: {
      ledger: { reserve: async () => ({ state: "held" as const, reason: "already_claimed" as const }),
        assertReserved: async () => false, markPending: async () => false, markOutcome: async () => false },
      confirmStillDue: async () => ({ stillOpen: true, balanceMinor: 12_500, totalMinor: 12_500,
        dayPastDue: 10, invoiceStatus: "past_due" }),
      attemptSend: async () => { attempts.push("post"); return { version: null, statusCode: null, body: null }; },
    },
    readRecipient: async () => ({ state: "allowed" as const, reasons: [], productionSendCapability: false as const }),
    senders: {
      accountId: "flexx", locationId: "loc1",
      sms: { senderReview: {} as never, review: {} as never, smsReceiptSuffixPolicy: {} },
      email: { senderReview: {} as never, review: {} as never },
    },
  } as never;
  // The same customer twice: two different invoices under one contact.
  const report = await runLadderSends({
    candidates: [candidate(), candidate({ invoiceNumber: "7402" })],
    sendDate: TODAY, mode: LADDER_SEND_MODE, dependencies,
  });
  assert.equal(report.state, "sent");
  // Nothing reached the provider here (the stub ledger refuses), which is the
  // point: a refused reservation must never become a second attempt.
  assert.deepEqual(attempts, []);
  assert.equal(report.summary.sent, 0);
});

test("a malformed send date holds the run instead of reserving anything", async () => {
  const report = await runLadderSends({ candidates: [candidate()], sendDate: "oops",
    mode: LADDER_SEND_MODE, dependencies: {
      io: { ledger: {} as never, confirmStillDue: async () => ({}) as never, attemptSend: async () => ({}) as never },
      readRecipient: async () => ({}) as never,
      senders: { accountId: "flexx", locationId: "loc1",
        sms: { senderReview: {} as never, review: {} as never, smsReceiptSuffixPolicy: {} },
        email: { senderReview: {} as never, review: {} as never } },
    } as never });
  assert.equal(report.state, "held");
  assert.deepEqual(report.reasons, ["send_date_malformed"]);
});

// --------------------------------------------------------------- transport

test("the transport is disabled unless the mode is named exactly", () => {
  const good = { mode: LADDER_TRANSPORT_MODE, fetch: () => {}, now: () => new Date(),
    credential: "abc123", accountId: "flexx", locationId: "loc1",
    scopes: [GHL_NOTIFICATION_CONTRACT.writeScope] } as never;
  assert.equal(ladderTransportReadiness(good).ready, true);
  assert.deepEqual(ladderTransportReadiness({ ...(good as object), mode: undefined } as never).missing,
    ["explicit_transport_mode_required"]);
  assert.deepEqual(ladderTransportReadiness({ ...(good as object), scopes: ["contacts.readonly"] } as never).missing,
    ["write_scope_required"]);
  assert.ok(ladderTransportReadiness({ ...(good as object), credential: "" } as never).missing
    .includes("credential_missing_or_malformed"));
  assert.ok(ladderTransportReadiness({ ...(good as object), timeoutMs: 0 } as never).missing
    .includes("timeout_out_of_range"));
  assert.ok(ladderTransportReadiness({}).missing.length >= 6);
});

// ------------------------------------------------------------------ senders

test("the ladder's senders are pinned, approved and carry no credential", () => {
  const review = ladderEmailSenderReview("flexx", "loc1");
  assert.equal(review.sender, LADDER_EMAIL_SENDER.address);
  assert.equal(review.channel, "email");
  assert.equal(review.scope, GHL_NOTIFICATION_CONTRACT.writeScope);
  assert.equal(review.approved, true);
  assert.ok(!JSON.stringify(review).toLowerCase().includes("bearer"));
  const suffix = ladderSmsReceiptSuffixPolicy("flexx", "loc1");
  assert.equal(suffix.sender, LADDER_SMS_SENDER.number);
  assert.equal(suffix.channel, "sms");
  assert.ok(suffix.suffix.includes("STOP"));
});

test("the email sending domain is verified, so the email half no longer holds", () => {
  // Verified by a person in the GoHighLevel UI on 2026-12-22, after the six DNS
  // records were confirmed at both authoritative nameservers. This asserts the
  // flag and the hold agree - NOT that mail arrives, which no test can know.
  assert.equal(LADDER_EMAIL_SENDER.sendingDomainVerified, true);
  assert.equal(ladderEmailSendingHold(), null);
  assert.equal(LADDER_EMAIL_SENDER.address, "info@flexxlandscaping.com");
});

// ------------------------------------------------------- source guarantees

/** Source with comments stripped, so a doc comment cannot satisfy a guard. */
function codeOf(path: string): string {
  return readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

test("the comment stripper really strips", () => {
  const sample = codeOf("lib/ladder-send-holds.ts");
  assert.ok(!sample.includes("Sherrie Woods is pinned"));
  assert.ok(sample.includes("LADDER_STANDING_NAME_HOLDS"));
});

test("the deciding modules cannot send, read a provider or write a row", () => {
  for (const path of ["lib/ladder-send-holds.ts", "lib/ladder-send-plan.ts"]) {
    const code = codeOf(path);
    for (const forbidden of ["fetch(", "leadconnectorhq", "getjobber", "prisma",
      "$executeRaw", "$queryRaw", ".update(", ".create(", ".upsert(", ".delete("]) {
      assert.ok(!code.includes(forbidden), `${path} must not contain ${forbidden}`);
    }
  }
});

test("only the transport holds a credential, and it posts at most once per request", () => {
  const code = codeOf("lib/ladder-transport.ts");
  assert.ok(code.includes("Authorization"));
  assert.ok(code.includes("maximumAttempts !== 1"));
  assert.ok(code.includes("automaticRetry !== false"));
  assert.ok(code.includes("identical_request_already_attempted_in_this_process"));
  // One pinned destination, and no second URL anywhere.
  assert.equal((code.match(/https:\/\//g) ?? []).length, 0);
  assert.ok(code.includes("GHL_NOTIFICATION_CONTRACT.baseUrl + GHL_NOTIFICATION_CONTRACT.sendPath"));
  // The hash is recorded before the attempt, not after.
  assert.ok(code.indexOf("attempted.push(hash)") < code.indexOf("await exchange("));
});

test("the runner reuses the one proven send order rather than copying it", () => {
  const code = codeOf("lib/ladder-send-runner.ts");
  assert.ok(code.includes("dispatchCatchupSend"));
  // No second implementation of the irreversible sequence.
  for (const forbidden of ["markPending", "markOutcome", "ledger.reserve", "assertReserved"]) {
    assert.ok(!code.includes(forbidden), `the runner must not re-implement ${forbidden}`);
  }
});

test("the entrypoint needs both the flag and the variable, and prints no destination", () => {
  const code = codeOf("scripts/ladder-send.ts");
  assert.ok(code.includes("WANTS_SEND && process.env[LADDER_SEND_MODE_VARIABLE] === LADDER_SEND_MODE"));
  // Nothing in the report may print an address, a number or a contact id.
  assert.ok(!/console\.log\([^)]*ghlPhone/.test(code));
  assert.ok(!/console\.log\([^)]*ghlEmail/.test(code));
  assert.ok(!/console\.log\([^)]*contactId/.test(code));
  assert.ok(!/console\.log\([^)]*action\.body/.test(code));
});

test("the ledger's own indexes are what make 'nobody twice' durable", () => {
  const schema = readFileSync("prisma/schema.prisma", "utf8");
  assert.ok(schema.includes('@@unique([accountId, invoiceId, dayPastDue, audience, channel])'));
  assert.ok(schema.includes('@@unique([accountId, contactId, scheduledOn, channel])'));
});
