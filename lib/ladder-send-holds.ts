/**
 * WHO THE LADDER MUST NEVER MESSAGE, and why each rule is a rule.
 *
 * Pure. Decides nothing about words, timing or money - only about identity. It
 * answers one question per customer: do we know, beyond doubt, that this
 * message would reach the person who owes this invoice? Anything short of yes
 * is a hold with a reason.
 *
 * THERE ARE TWO INDEPENDENT LAYERS HERE, AND THAT IS DELIBERATE.
 *
 *   1. A NAMED HOLD LIST, supplied by the deployment, fail-closed.
 *      The owner keeps a private review note of every customer whose identity
 *      is currently unresolved (duplicate GoHighLevel contacts, two real payers
 *      behind one address, an opt-out created by a past merge). That note holds
 *      real names, emails and phone numbers, so it is NOT in this repository
 *      and never will be. What this module takes instead is the list of Jobber
 *      client ids from it, through `FLEXX_LADDER_CONTACT_HOLD_CLIENT_IDS`.
 *
 *      IT FAILS CLOSED. An unset, empty or unreadable list does not mean "no
 *      holds", it means the hold list is unavailable - so EVERY customer holds
 *      with `contact_hold_list_not_configured` and nobody is messaged. A
 *      missing variable must never be the thing that lets a held customer
 *      through.
 *
 *   2. STRUCTURAL GUARDS, computed from the data itself, every run.
 *      The list above is a snapshot a person maintains, and a snapshot goes
 *      stale: a duplicate created tomorrow is not on it. So the same classes of
 *      ambiguity are ALSO detected from live counts, with no list involved:
 *
 *        - one email belonging to several Jobber customers
 *        - one phone belonging to several Jobber customers
 *        - anything other than exactly one matching GoHighLevel contact
 *
 *      Each of those is a case where choosing a recipient would be a guess, and
 *      a guess here posts one property's invoice to another property's owner.
 *
 *      Neither layer is a substitute for the other. The list catches what only
 *      a person can know (two real payers who look identical to a machine); the
 *      guards catch what the list cannot (whatever changed since it was
 *      written). A customer is messaged only when BOTH are satisfied.
 *
 * SHERRIE WOODS IS PINNED, not left to the variable. She is a standing hold the
 * owner has restated repeatedly, and `scripts/catchup-run.ts` already excludes
 * her by name, so the name is pinned here too rather than depending on a
 * deployment detail being right. Pinning it means she holds even if the
 * variable is replaced, mistyped or shortened.
 */

/** The environment variable carrying the private review note's Jobber client ids. */
export const LADDER_HOLD_LIST_VARIABLE = "FLEXX_LADDER_CONTACT_HOLD_CLIENT_IDS" as const;

/**
 * Standing holds the owner has stated in words, pinned by name.
 *
 * Matched case-insensitively against the Jobber client name with whitespace
 * collapsed, the same comparison `scripts/catchup-run.ts` already uses, so the
 * two cannot disagree about who is excluded.
 */
export const LADDER_STANDING_NAME_HOLDS: readonly string[] = Object.freeze([
  "Sherrie Woods",
]);

/** What the caller knows about one customer's identity. Counts and ids only. */
export type LadderIdentityFacts = Readonly<{
  /** The Jobber client that owns the invoices. */
  jobberClientId: string | null;
  clientName: string | null;
  /**
   * How many GoHighLevel contacts matched this customer exactly. Anything but
   * 1 holds; -1 means the read failed, which also holds.
   */
  exactContactMatches: number;
  /** The single matching contact's id, when there is exactly one. */
  contactId: string | null;
  /**
   * How many DISTINCT Jobber customers carry this customer's email. One is
   * normal. More than one means the address cannot identify a payer.
   * Null means it could not be counted, which holds.
   */
  jobberCustomersSharingEmail: number | null;
  /** The same count for the phone number. Null holds. */
  jobberCustomersSharingPhone: number | null;
}>;

export type LadderHoldDecision = Readonly<{
  /** True only when every rule above is satisfied. */
  allowed: boolean;
  /** Stable machine reasons. They carry counts, never a name or an address. */
  reasons: readonly string[];
}>;

const sorted = (values: readonly string[]) => Object.freeze([...new Set(values)].sort());
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const normalize = (value: string) => value.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * The hold list as the deployment supplies it, or null when it is unusable.
 *
 * Null is the fail-closed signal and the caller must treat it as "hold
 * everyone". An entry is kept only if it looks like an identifier at all, and a
 * list whose every entry is junk is unusable rather than empty - a variable set
 * to "," is a mistake, not a decision to hold nobody.
 */
export function ladderHoldListFromEnv(
  env: Record<string, string | undefined> = process.env,
): readonly string[] | null {
  const raw = env[LADDER_HOLD_LIST_VARIABLE];
  if (!text(raw)) return null;
  const entries = raw.split(",").map(value => value.trim()).filter(value => value.length >= 8);
  return entries.length ? Object.freeze([...new Set(entries)]) : null;
}

/**
 * May the ladder message this customer at all?
 *
 * `holdList` null means the list is unavailable, which holds everyone. Pass the
 * result of `ladderHoldListFromEnv()` straight through; do not substitute an
 * empty array for a missing variable, because an empty array says "the owner
 * reviewed the holds and there are none", which is a different claim.
 */
export function ladderIdentityHold(
  facts: LadderIdentityFacts,
  holdList: readonly string[] | null,
): LadderHoldDecision {
  const reasons: string[] = [];

  if (!facts || typeof facts !== "object") {
    return Object.freeze({ allowed: false, reasons: sorted(["identity_facts_malformed"]) });
  }

  // Layer 1a: the list must exist before anyone can pass it.
  if (!Array.isArray(holdList)) {
    reasons.push("contact_hold_list_not_configured");
  } else if (text(facts.jobberClientId) && holdList.includes(facts.jobberClientId.trim())) {
    reasons.push("customer_is_on_the_reviewed_contact_hold_list");
  }

  // Layer 1b: the pinned standing holds, independent of any variable.
  if (text(facts.clientName)) {
    const name = normalize(facts.clientName);
    if (LADDER_STANDING_NAME_HOLDS.some(held => name.includes(normalize(held)))) {
      reasons.push("customer_is_a_standing_hold");
    }
  }

  // Layer 2: the structural guards, from this run's own counts.
  if (facts.exactContactMatches !== 1) {
    reasons.push(facts.exactContactMatches === 0
      ? "no_exact_ghl_contact"
      : facts.exactContactMatches < 0
        ? "ghl_contact_read_failed"
        : "several_ghl_contacts_match_this_customer");
  }
  if (!text(facts.contactId)) reasons.push("no_usable_contact_id");

  const email = facts.jobberCustomersSharingEmail;
  if (typeof email !== "number" || !Number.isFinite(email)) {
    reasons.push("shared_email_count_unreadable");
  } else if (email > 1) {
    // The rule the owner stated in words: never guess a recipient when an email
    // belongs to more than one Jobber customer.
    reasons.push(`email_shared_by_several_jobber_customers: ${email}`);
  }

  const phone = facts.jobberCustomersSharingPhone;
  if (typeof phone !== "number" || !Number.isFinite(phone)) {
    reasons.push("shared_phone_count_unreadable");
  } else if (phone > 1) {
    // The same ambiguity on the other channel. The private review note records
    // two real cases of it - a company line also sitting on a resident's record,
    // and one person's number across three property records - and texting the
    // wrong one of those is the same mistake as emailing the wrong one.
    reasons.push(`phone_shared_by_several_jobber_customers: ${phone}`);
  }

  return Object.freeze({ allowed: reasons.length === 0, reasons: sorted(reasons) });
}
