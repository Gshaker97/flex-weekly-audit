/**
 * WHO THE CATCH-UP IS SENT FROM, and the two people it is sent to differently.
 *
 * Pure data and pure predicates. Nothing here sends, and nothing here grants
 * permission to send - the reviewed sender objects the contract demands are
 * still assembled by the deployment, which owns the credential. This module
 * only pins WHICH addresses those reviews are allowed to be about, so a typo or
 * a swapped sender cannot slip through unnoticed.
 *
 * THE EMAIL ADDRESS. `info@flexxlandscaping.com`, the dedicated header set on
 * the verified sending domain `lc.flexxlandscaping.com` (2026-12-22). It is
 * kept identical to the ladder's pinned address so the two cannot drift apart
 * about who the company is. The mailbox was confirmed active in the company's
 * Google Workspace, not assumed, and no test email was sent to establish it.
 * It replaces `preston@flexxlandscaping.com`, which was the location record's
 * own address and the best available while no domain was verified.
 *
 * THE SENDING DOMAIN IS VERIFIED, AND A PERSON ESTABLISHED THAT, NOT THE API.
 * The API still exposes no verified-sending-identity or dedicated-domain
 * endpoint - `/emails/verified-identities`, `/emails/dedicated-domains` and
 * `/locations/<id>/dedicated-domains` are all still 404 - so this remains a
 * human check written down, exactly as before. What changed is the answer: the
 * domain's six DNS records were published and confirmed at both authoritative
 * nameservers, and the GHL UI reports the domain verified and ready to send.
 *
 * THE FLAG BELOW IS RECORDED, NOT OBEYED. Nothing in the catch-up path branches
 * on `sendingDomainVerified`; it is stamped onto the sender attestation and
 * read by people afterwards. That is why the 2026-11-24 run attempted 16 emails
 * while it was false, and why flipping it arms nothing by itself. A verified
 * domain is permission to send, not proof of arrival: GHL warns a new sending
 * domain needs two to four weeks of warm-up, and this one has no history.
 */
import { LADDER_SMS_SENDER } from "./notification-ladder-sender-policy";

/** The pinned SMS sender, reused rather than restated so the two cannot drift. */
export const CATCHUP_SMS_SENDER = LADDER_SMS_SENDER;

export const CATCHUP_EMAIL_SENDER = Object.freeze({
  address: "info@flexxlandscaping.com",
  /** How this address was arrived at, not an assertion that it works. */
  source: "ghl-dedicated-domain-header" as const,
  observedOn: "2026-12-22" as const,
  evidenceRef: "GHL Email Services > Dedicated Domain lc.flexxlandscaping.com: verified, dedicated header info@flexxlandscaping.com",
  /**
   * TRUE since 2026-12-22, and only a person can change it. No API endpoint
   * reports whether the sending domain is verified, so this tracks what
   * somebody confirmed in the GHL UI. It is recorded on the attestation, never
   * branched on, so it describes the send rather than gating it.
   */
  sendingDomainVerified: true as const,
});

/**
 * The two people who get an email and no text, by name, with the reason.
 *
 * A BOUNDED LIST, NOT A RULE. "No phone, so email only" as a general rule would
 * quietly halve the approved message for anyone whose contact record happens to
 * be thin. These two were checked individually against Jobber and approved
 * individually by the owner on 2026-11-24, so they are written down one by one
 * and everybody else still holds.
 */
export const CATCHUP_EMAIL_ONLY_EXCEPTIONS = Object.freeze({
  /** No phone number in Jobber or GHL. There is nothing to text. */
  "7259": Object.freeze({
    clientName: "Joshua Heyrend",
    reason: "no_phone_in_jobber_or_ghl" as const,
    evidenceRef: "Jobber client.phones empty 2026-11-24; GHL contact has no phone",
  }),
  /**
   * RESOLVED 2026-11-24, AND KEPT ANYWAY AS A FALLBACK.
   *
   * Jobber had a phone for Brian Carey but his GHL contact did not, and the
   * send contract requires the destination to be an exact association of the
   * contact (`destination_not_exact_contact_association`), so he was email
   * only. The owner then approved a single CRM write and the number was copied
   * onto his GHL contact (one field, verified before and after, nothing else
   * touched). He now plans as an ordinary both-channel recipient.
   *
   * This entry stays because it costs nothing and protects something: the
   * exception only applies when the contact has NO phone
   * (`emailOnly = !phone && catchupIsEmailOnly(...)`). So with the number in
   * place it is inert, and if that number were ever removed from the contact
   * again he would fall back to email only rather than holding entirely and
   * going unmessaged.
   */
  "7299": Object.freeze({
    clientName: "Brian Carey",
    reason: "jobber_has_a_phone_but_the_ghl_contact_does_not" as const,
    evidenceRef: "Jobber client.phones had 1 primary number 2026-11-24; "
      + "copied onto the GHL contact by approved write 2026-11-24, exception now inert",
  }),
} as const);

export type CatchupEmailOnlyReason =
  (typeof CATCHUP_EMAIL_ONLY_EXCEPTIONS)[keyof typeof CATCHUP_EMAIL_ONLY_EXCEPTIONS]["reason"];

/**
 * Is EVERY invoice in this message covered by a named email-only exception?
 *
 * All of them, deliberately. A customer with one excepted invoice and one
 * ordinary one is not an email-only customer; they are a customer whose text
 * should have gone out, and silently dropping it would be the exact failure the
 * bounded list exists to prevent.
 */
export function catchupIsEmailOnly(invoiceNumbers: readonly string[]): boolean {
  if (!Array.isArray(invoiceNumbers) || invoiceNumbers.length === 0) return false;
  return invoiceNumbers.every(number =>
    typeof number === "string"
    && Object.hasOwn(CATCHUP_EMAIL_ONLY_EXCEPTIONS, number.trim()));
}

/** The named reason for each excepted invoice, for the run's own record. */
export function catchupEmailOnlyReasons(invoiceNumbers: readonly string[]): readonly string[] {
  if (!Array.isArray(invoiceNumbers)) return Object.freeze([]);
  const reasons = invoiceNumbers
    .map(number => typeof number === "string" ? number.trim() : "")
    .filter(number => Object.hasOwn(CATCHUP_EMAIL_ONLY_EXCEPTIONS, number))
    .map(number => `${number}:${(CATCHUP_EMAIL_ONLY_EXCEPTIONS as Record<string, { reason: string }>)[number].reason}`);
  return Object.freeze([...new Set(reasons)].sort());
}
