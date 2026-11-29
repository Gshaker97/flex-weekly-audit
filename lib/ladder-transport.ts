/**
 * THE LADDER'S ONE CREDENTIALED POST, and nothing else.
 *
 * It receives a FINISHED request - built by the pinned send contract, which has
 * already checked the sender review, the consent read and the exact body hash -
 * and either posts it once or refuses. It cannot choose a recipient, write
 * words, decide an invoice is owed, or approve a sender.
 *
 * WHY THIS IS NOT `lib/catchup-transport.ts`, WHICH ALREADY POSTS SAFELY.
 * That transport is gated on an APPROVED MANIFEST: a person reads every message
 * and approves the set by naming its hash. That was exactly right for a
 * one-time batch of 31 messages, and it is unworkable for a reminder that runs
 * every morning - it would mean a person approving a hash before anyone is
 * chased, every day, forever, and the first morning nobody did it the ladder
 * would silently stop.
 *
 * WHAT REPLACES THE MANIFEST, THEREFORE. Not nothing - five standing checks,
 * each of which a person has already reviewed once:
 *
 *   the words        pinned per rung and re-checked against their own validator
 *                    by `notification-ladder-plan.ts`; a body that fails is a
 *                    hold, so no careless edit can become a false claim
 *   the senders      pinned in `notification-ladder-sender-policy.ts` with the
 *                    owner's approval reference, never read from a variable
 *   the recipient    one exact GoHighLevel contact, live consent read, and the
 *                    identity hold list in `ladder-send-holds.ts`, fail-closed
 *   the money        re-read live from Jobber immediately before the send, in
 *                    `catchup-dispatch.ts`, including the exact figure the
 *                    words state
 *   once only        the notification ledger's unique indexes, which are
 *                    durable and have no release
 *
 * WHAT IT KEEPS FROM BOTH EXISTING TRANSPORTS, DELIBERATELY UNCHANGED: one
 * attempt and never a retry, the pinned URL and version, the request byte
 * ceiling, the response byte and chunk ceilings, a hard timeout,
 * `redirect: "error"`, fatal UTF-8 decoding, and no logging of any response or
 * secret.
 *
 * WHAT IT ADDS: it is off unless the mode is named exactly, and the same
 * byte-exact request is never posted twice in one process.
 */
import { createHash } from "node:crypto";
import { GHL_NOTIFICATION_CONTRACT, type GhlHttpObservation, type GhlRequestDescriptor } from "./notification-ghl-contract";
import { GHL_TRANSPORT_LIMITS, type GhlPostFetch } from "./notification-ghl-transport";

/** The one mode string that permits a send. Absent means disabled. */
export const LADDER_TRANSPORT_MODE = "ladder-one-attempt" as const;

export type LadderTransportOptions = Readonly<{
  /** Absent means disabled, whatever else is supplied. */
  mode?: typeof LADDER_TRANSPORT_MODE;
  fetch: GhlPostFetch;
  credential: string;
  accountId: string;
  locationId: string;
  scopes: readonly string[];
  now: () => Date;
  timeoutMs?: number;
}>;

export type LadderTransportReadiness = Readonly<{ ready: boolean; missing: readonly string[] }>;

export type LadderTransport = Readonly<{
  /** Matches `CatchupDispatchIO["attemptSend"]`, so the dispatcher is unchanged. */
  attemptSend(descriptor: GhlRequestDescriptor): Promise<GhlHttpObservation>;
  readonly attempted: readonly string[];
  readonly refused: readonly Readonly<{ requestSha256: string; reason: string }>[];
}>;

/** An observation the acceptance parser cannot accept: "we did not send, and we know it". */
const NOT_SENT: GhlHttpObservation = Object.freeze({ version: null, statusCode: null, body: null });
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

/**
 * What is still missing before this transport could send anything.
 *
 * Checked BEFORE the dispatcher reserves a ledger row, because the ledger has
 * no release: a row reserved for a message a misconfigured transport then
 * refuses is stuck forever, and that invoice can never be messaged again at
 * that rung. Readiness is how a bad configuration costs nothing.
 */
export function ladderTransportReadiness(options: Partial<LadderTransportOptions>): LadderTransportReadiness {
  const missing: string[] = [];
  if (options?.mode !== LADDER_TRANSPORT_MODE) missing.push("explicit_transport_mode_required");
  if (typeof options?.fetch !== "function") missing.push("http_client_required");
  if (typeof options?.now !== "function") missing.push("clock_required");
  if (!text(options?.credential) || !/^[\x21-\x7e]{1,8192}$/.test(options!.credential!)) missing.push("credential_missing_or_malformed");
  if (!text(options?.accountId)) missing.push("account_id_required");
  if (!text(options?.locationId)) missing.push("location_id_required");
  if (!Array.isArray(options?.scopes) || !options!.scopes!.includes(GHL_NOTIFICATION_CONTRACT.writeScope)) {
    missing.push("write_scope_required");
  }
  const timeoutMs = options?.timeoutMs ?? GHL_TRANSPORT_LIMITS.timeoutMs;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > GHL_TRANSPORT_LIMITS.maxTimeoutMs) {
    missing.push("timeout_out_of_range");
  }
  return Object.freeze({ ready: missing.length === 0, missing: Object.freeze([...new Set(missing)].sort()) });
}

export function createLadderTransport(options: LadderTransportOptions): LadderTransport {
  const readiness = ladderTransportReadiness(options);
  if (!readiness.ready) throw new Error(`invalid_ladder_transport_configuration:${readiness.missing.join(",")}`);

  const { fetch: post, credential, now } = options;
  const timeoutMs = options.timeoutMs ?? GHL_TRANSPORT_LIMITS.timeoutMs;
  const headers = Object.freeze({
    Authorization: `Bearer ${credential}`,
    Version: GHL_NOTIFICATION_CONTRACT.version,
    "Content-Type": "application/json" as const,
    Accept: "application/json" as const,
  });
  const attempted: string[] = [];
  const refused: { requestSha256: string; reason: string }[] = [];

  /** Every reason a finished request is still not postable. */
  function reject(descriptor: GhlRequestDescriptor): string | null {
    if (!descriptor || typeof descriptor !== "object") return "descriptor_missing";
    if (descriptor.method !== "POST") return "descriptor_method_not_post";
    if (descriptor.url !== GHL_NOTIFICATION_CONTRACT.baseUrl + GHL_NOTIFICATION_CONTRACT.sendPath) return "descriptor_url_not_pinned_send_path";
    if (descriptor.headers?.Version !== GHL_NOTIFICATION_CONTRACT.version) return "descriptor_version_mismatch";
    if ((descriptor.body as Record<string, unknown> | undefined)?.status !== "pending") return "descriptor_status_not_pending";
    if (descriptor.maximumAttempts !== 1 || descriptor.automaticRetry !== false) return "descriptor_retry_policy_mismatch";
    if (typeof descriptor.serializedBody !== "string") return "descriptor_body_not_serialized";
    if (Buffer.byteLength(descriptor.serializedBody, "utf8") > GHL_TRANSPORT_LIMITS.requestBytes) return "request_byte_limit";
    return null;
  }

  async function exchange(body: string): Promise<GhlHttpObservation | null> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined, cancel: (() => void) | undefined;
    const abort = () => { controller.abort(); cancel?.(); };
    try {
      const deadline = new Promise<null>(resolve => { timer = setTimeout(() => { abort(); resolve(null); }, timeoutMs); });
      const read = (async (): Promise<GhlHttpObservation | null> => {
        const response = await post(GHL_NOTIFICATION_CONTRACT.baseUrl + GHL_NOTIFICATION_CONTRACT.sendPath,
          { method: "POST", headers, body, redirect: "error", signal: controller.signal });
        if (controller.signal.aborted || !Number.isSafeInteger(response.status)
          || response.status < 100 || response.status > 599 || !response.body) return null;
        const reader = response.body.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
        cancel = () => { try { void reader.cancel().catch(() => {}); } catch { /* No response or secret logging. */ } };
        const chunks: string[] = [];
        let bytes = 0;
        while (true) {
          const chunk = await reader.read();
          if (controller.signal.aborted) return null;
          if (chunk.done) break;
          if (!(chunk.value instanceof Uint8Array) || !chunk.value.byteLength
            || chunks.length >= GHL_TRANSPORT_LIMITS.responseChunks) { abort(); return null; }
          bytes += chunk.value.byteLength;
          if (bytes > GHL_TRANSPORT_LIMITS.responseBytes) { abort(); return null; }
          chunks.push(decoder.decode(chunk.value, { stream: true }));
        }
        chunks.push(decoder.decode());
        if (controller.signal.aborted) return null;
        return { version: GHL_NOTIFICATION_CONTRACT.version, statusCode: response.status, body: JSON.parse(chunks.join("")) as unknown };
      })();
      return await Promise.race([read, deadline]);
    } catch { return null; }
    finally { if (timer !== undefined) clearTimeout(timer); abort(); }
  }

  return Object.freeze({
    get attempted() { return Object.freeze([...attempted]); },
    get refused() { return Object.freeze(refused.map(row => Object.freeze({ ...row }))); },

    async attemptSend(descriptor: GhlRequestDescriptor): Promise<GhlHttpObservation> {
      let hash = "";
      try {
        const bad = reject(descriptor);
        if (bad) { refused.push({ requestSha256: "", reason: bad }); return NOT_SENT; }
        hash = sha256(descriptor.serializedBody);
        // Recorded BEFORE the attempt, so an attempt that crashes or times out
        // cannot be mistaken for one that never happened.
        if (attempted.includes(hash)) {
          refused.push({ requestSha256: hash, reason: "identical_request_already_attempted_in_this_process" });
          return NOT_SENT;
        }
        if (!Number.isFinite(now().getTime())) { refused.push({ requestSha256: hash, reason: "clock_unreadable" }); return NOT_SENT; }
        attempted.push(hash);
        // A null exchange is a real, final uncertain outcome. Not a retry.
        return (await exchange(descriptor.serializedBody)) ?? NOT_SENT;
      } catch {
        if (hash && !attempted.includes(hash)) refused.push({ requestSha256: hash, reason: "attempt_threw_before_send" });
        return NOT_SENT;
      }
    },
  });
}
