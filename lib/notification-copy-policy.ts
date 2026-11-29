/** Exact known non-monetary copy shape, not template approval or send authorization. */
import { createHash } from "node:crypto";
import type { Event } from "./notification-gate";
import { LADDER_OFFICE_PHONE } from "./notification-ladder-copy";

export const ORIGINAL_DAY10_SMS_BODY = "This is a friendly reminder your invoice is 10 days past due. We kindly ask this invoice be paid as soon as possible to avoid any late fees. Please reach out to our office at 602-329-7865 if you have any questions or concerns.";
const originalDay10Digest = createHash("sha256").update(ORIGINAL_DAY10_SMS_BODY, "utf8").digest("hex");

/**
 * THE OWNER'S DAY 10 TEXT, given word for word on 2026-11-29.
 *
 * It is the original sentence for sentence; only the office line moved to the
 * end, where the owner wants it on every rung. It claims nothing about the
 * account - late fees appear only as something to avoid - and it names no
 * amount, exactly like the original, which is why it is permitted below.
 *
 * ORIGINAL_DAY10_SMS_BODY above is deliberately left alone: five other modules
 * compare against it by exact equality as the approved template of the older
 * automatic reminder path, and changing it would silently re-approve that path's
 * copy too.
 */
export const OWNER_DAY10_SMS_BODY =
  "This is a friendly reminder your invoice is 10 days past due. We kindly ask this invoice be "
  + "paid as soon as possible to avoid any late fees. If you have any questions or concerns "
  + `please reach out to our office at ${LADDER_OFFICE_PHONE}.`;
const ownerDay10Digest = createHash("sha256").update(OWNER_DAY10_SMS_BODY, "utf8").digest("hex");

/** Both day 10 texts name no amount. Nothing else is permitted to. */
const DAY10_DIGESTS_NAMING_NO_AMOUNT: readonly string[] =
  Object.freeze([originalDay10Digest, ownerDay10Digest]);

/** This narrow exception says only that this exact body does not render money. The existing
 * gate still requires an approved exact template, positive unchanged source balance and all
 * other proofs. No caller boolean can conceal an amount, and no currency value is invented. */
export function permitsUnknownCurrency(event: Pick<Event, "dayPastDue" | "audience" | "channel" | "bodyDigest" | "claimedFacts">): boolean {
  return event.dayPastDue === 10 && event.audience === "homeowner" && event.channel === "sms" &&
    DAY10_DIGESTS_NAMING_NO_AMOUNT.includes(event.bodyDigest as string) &&
    Array.isArray(event.claimedFacts) && event.claimedFacts.length === 0;
}
