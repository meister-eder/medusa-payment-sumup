"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SumUpClient = void 0;
const types_1 = require("../types");
const SUMUP_API_BASE = "https://api.sumup.com";
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RETRIES = 3;
// Calls run inside customer requests and Medusa's cart lock, so never wait long.
const MAX_BACKOFF_MS = 10_000;
// Use zero-delay backoff in tests so the suite stays fast.
const BASE_BACKOFF_MS = process.env.NODE_ENV === "test" ? 0 : 300;
// Fields that must never appear in logged/thrown error messages.
const SENSITIVE_FIELDS = new Set([
    "card",
    "cvv",
    "pan",
    "pan_fingerprint",
    "token",
    "number",
    "secret",
]);
/** Recursively drop sensitive keys from a parsed value (objects + arrays). */
function redactValue(value) {
    if (Array.isArray(value))
        return value.map(redactValue);
    if (value && typeof value === "object") {
        const out = {};
        for (const [key, val] of Object.entries(value)) {
            if (SENSITIVE_FIELDS.has(key.toLowerCase()))
                continue;
            out[key] = redactValue(val);
        }
        return out;
    }
    return value;
}
/** Strips sensitive keys from a JSON error body before it appears in error messages. */
function redactErrorBody(text) {
    try {
        const redacted = redactValue(JSON.parse(text));
        const serialized = JSON.stringify(redacted);
        // Bound the final size regardless of shape.
        return serialized.length > 1000
            ? `${serialized.slice(0, 1000)}…`
            : serialized;
    }
    catch {
        // Non-JSON body (e.g. HTML gateway error) — truncate to avoid noise.
        return text.length > 500 ? `${text.slice(0, 500)}…` : text;
    }
}
/** Classify an HTTP status code into a SumUpErrorType. */
function classifyStatus(status) {
    if (status === 401 || status === 403)
        return "auth";
    if (status === 404)
        return "not_found";
    if (status === 409)
        return "conflict";
    if (status === 429)
        return "rate_limit";
    if (status >= 500)
        return "server";
    // All other 4xx (400, 402, 405, 410, 422, …) are client errors: retrying
    // won't help, so classify as non-retryable "validation" rather than "server".
    return "validation";
}
/** Async sleep.  Resolves immediately when ms ≤ 0. */
function sleep(ms) {
    if (ms <= 0)
        return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, ms));
}
/**
 * Compute how long to wait before the next retry.
 * Respects the `Retry-After` header (seconds) when provided by the server,
 * otherwise uses bounded exponential back-off with ±30 % jitter.
 */
function backoffMs(attempt, retryAfterSec) {
    if (retryAfterSec !== undefined && !Number.isNaN(retryAfterSec)) {
        return Math.min(retryAfterSec * 1_000, MAX_BACKOFF_MS);
    }
    const base = BASE_BACKOFF_MS * 2 ** attempt;
    const jitter = Math.random() * base * 0.3;
    return Math.min(base + jitter, MAX_BACKOFF_MS);
}
class SumUpClient {
    constructor(options) {
        this.headers = {
            Authorization: `Bearer ${options.apiKey}`,
            "Content-Type": "application/json",
        };
    }
    /**
     * Central request dispatcher.  Handles timeouts, error classification,
     * and retries (with back-off) for transient failures (5xx, rate-limit,
     * network errors, and timeouts).
     */
    async request(url, init, attempt = 0) {
        let res;
        // Only idempotent methods may be auto-retried. Retrying a POST
        // (createCheckout, refundTransaction) after a timeout / 5xx risks a
        // DUPLICATE side effect — e.g. a second refund — because the first
        // request may have been processed by SumUp before the response was
        // lost. GET/DELETE can be safely replayed.
        const method = (init.method ?? "GET").toUpperCase();
        const isIdempotent = method === "GET" || method === "DELETE";
        // ── Network / timeout ──────────────────────────────────────────
        try {
            res = await fetch(url, {
                ...init,
                headers: this.headers,
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
        }
        catch (err) {
            const isTimeout = err?.name === "TimeoutError" || err?.name === "AbortError";
            const type = isTimeout ? "timeout" : "network";
            if (isIdempotent && attempt < MAX_RETRIES) {
                await sleep(backoffMs(attempt));
                return this.request(url, init, attempt + 1);
            }
            throw new types_1.SumUpClientError(isTimeout
                ? `SumUp request timed out after ${REQUEST_TIMEOUT_MS}ms`
                : `SumUp network error: ${err?.message ?? "unknown"}`, type);
        }
        // ── Success ────────────────────────────────────────────────────
        if (res.ok) {
            if (res.status === 204)
                return undefined;
            // Some success responses (e.g. DELETE/refund) carry an empty or
            // non-JSON body. Reading text first avoids res.json() throwing a raw
            // SyntaxError that would escape our typed-error contract.
            const text = await res.text().catch(() => "");
            if (text.trim() === "")
                return undefined;
            try {
                return JSON.parse(text);
            }
            catch {
                throw new types_1.SumUpClientError(`SumUp returned a non-JSON success body (${res.status})`, "server", res.status);
            }
        }
        // ── Error response ─────────────────────────────────────────────
        const bodyText = await res.text().catch(() => "");
        const type = classifyStatus(res.status);
        const isRetryable = type === "rate_limit" || type === "server";
        if (isIdempotent && isRetryable && attempt < MAX_RETRIES) {
            const retryAfterHeader = res.headers.get("Retry-After");
            const retryAfterSec = retryAfterHeader != null
                ? parseInt(retryAfterHeader, 10)
                : undefined;
            await sleep(backoffMs(attempt, retryAfterSec));
            return this.request(url, init, attempt + 1);
        }
        throw new types_1.SumUpClientError(`SumUp API error (${res.status}): ${redactErrorBody(bodyText)}`, type, res.status);
    }
    async createCheckout(params) {
        return this.request(`${SUMUP_API_BASE}/v0.1/checkouts`, {
            method: "POST",
            body: JSON.stringify(params),
        });
    }
    async getCheckout(checkoutId) {
        return this.request(`${SUMUP_API_BASE}/v0.1/checkouts/${encodeURIComponent(checkoutId)}`, { method: "GET" });
    }
    async deactivateCheckout(checkoutId) {
        try {
            await this.request(`${SUMUP_API_BASE}/v0.1/checkouts/${encodeURIComponent(checkoutId)}`, { method: "DELETE" });
        }
        catch (err) {
            // A 404 means the checkout is already gone — treat as success.
            if (err instanceof types_1.SumUpClientError && err.type === "not_found")
                return;
            throw err;
        }
    }
    async refundTransaction(transactionId, amount) {
        const body = {};
        if (amount !== undefined)
            body.amount = amount;
        return this.request(`${SUMUP_API_BASE}/v0.1/me/refund/${encodeURIComponent(transactionId)}`, { method: "POST", body: JSON.stringify(body) });
    }
}
exports.SumUpClient = SumUpClient;
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoic3VtdXAtY2xpZW50LmpzIiwic291cmNlUm9vdCI6IiIsInNvdXJjZXMiOlsiLi4vLi4vLi4vLi4vLi4vLi4vc3JjL3Byb3ZpZGVycy9zdW11cC9jb3JlL3N1bXVwLWNsaWVudC50cyJdLCJuYW1lcyI6W10sIm1hcHBpbmdzIjoiOzs7QUFNQSxvQ0FBNEM7QUFFNUMsTUFBTSxjQUFjLEdBQUcsdUJBQXVCLENBQUM7QUFDL0MsTUFBTSxrQkFBa0IsR0FBRyxNQUFNLENBQUM7QUFDbEMsTUFBTSxXQUFXLEdBQUcsQ0FBQyxDQUFDO0FBQ3RCLGlGQUFpRjtBQUNqRixNQUFNLGNBQWMsR0FBRyxNQUFNLENBQUM7QUFFOUIsMkRBQTJEO0FBQzNELE1BQU0sZUFBZSxHQUFHLE9BQU8sQ0FBQyxHQUFHLENBQUMsUUFBUSxLQUFLLE1BQU0sQ0FBQyxDQUFDLENBQUMsQ0FBQyxDQUFDLENBQUMsQ0FBQyxHQUFHLENBQUM7QUFFbEUsaUVBQWlFO0FBQ2pFLE1BQU0sZ0JBQWdCLEdBQUcsSUFBSSxHQUFHLENBQUM7SUFDL0IsTUFBTTtJQUNOLEtBQUs7SUFDTCxLQUFLO0lBQ0wsaUJBQWlCO0lBQ2pCLE9BQU87SUFDUCxRQUFRO0lBQ1IsUUFBUTtDQUNULENBQUMsQ0FBQztBQUVILDhFQUE4RTtBQUM5RSxTQUFTLFdBQVcsQ0FBQyxLQUFjO0lBQ2pDLElBQUksS0FBSyxDQUFDLE9BQU8sQ0FBQyxLQUFLLENBQUM7UUFBRSxPQUFPLEtBQUssQ0FBQyxHQUFHLENBQUMsV0FBVyxDQUFDLENBQUM7SUFDeEQsSUFBSSxLQUFLLElBQUksT0FBTyxLQUFLLEtBQUssUUFBUSxFQUFFLENBQUM7UUFDdkMsTUFBTSxHQUFHLEdBQTRCLEVBQUUsQ0FBQztRQUN4QyxLQUFLLE1BQU0sQ0FBQyxHQUFHLEVBQUUsR0FBRyxDQUFDLElBQUksTUFBTSxDQUFDLE9BQU8sQ0FBQyxLQUFnQyxDQUFDLEVBQUUsQ0FBQztZQUMxRSxJQUFJLGdCQUFnQixDQUFDLEdBQUcsQ0FBQyxHQUFHLENBQUMsV0FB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