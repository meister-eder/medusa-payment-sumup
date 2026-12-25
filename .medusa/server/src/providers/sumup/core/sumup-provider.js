"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const utils_1 = require("@medusajs/framework/utils");
const sumup_client_1 = require("./sumup-client");
const types_1 = require("../types");
// ISO-4217: 3 uppercase alpha characters.
const CURRENCY_RE = /^[A-Z]{3}$/;
const SUMUP_STATUS_MAP = {
    PENDING: utils_1.PaymentSessionStatus.PENDING,
    PAID: utils_1.PaymentSessionStatus.CAPTURED,
    FAILED: utils_1.PaymentSessionStatus.ERROR,
    EXPIRED: utils_1.PaymentSessionStatus.CANCELED,
};
class SumUpProviderService extends utils_1.AbstractPaymentProvider {
    static validateOptions(options) {
        if (!options.apiKey || typeof options.apiKey !== "string") {
            throw new utils_1.MedusaError(utils_1.MedusaError.Types.INVALID_DATA, "SumUp API key (apiKey) is required.");
        }
        if (!options.merchantCode || typeof options.merchantCode !== "string") {
            throw new utils_1.MedusaError(utils_1.MedusaError.Types.INVALID_DATA, "SumUp merchant code (merchantCode) is required.");
        }
        if (!options.medusaUrl || typeof options.medusaUrl !== "string") {
            throw new utils_1.MedusaError(utils_1.MedusaError.Types.INVALID_DATA, "Medusa backend URL (medusaUrl) is required.");
        }
        if (!options.redirectUrl || typeof options.redirectUrl !== "string") {
            throw new utils_1.MedusaError(utils_1.MedusaError.Types.INVALID_DATA, "Redirect URL (redirectUrl) is required.");
        }
        // Fail fast on malformed URLs instead of silently building broken
        // webhook / redirect links at request time.
        for (const key of ["medusaUrl", "redirectUrl"]) {
            const value = options[key];
            let parsed;
            try {
                parsed = new URL(value);
            }
            catch {
                throw new utils_1.MedusaError(utils_1.MedusaError.Types.INVALID_DATA, `SumUp ${key} must be a valid absolute URL, got "${value}".`);
            }
            if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
                throw new utils_1.MedusaError(utils_1.MedusaError.Types.INVALID_DATA, `SumUp ${key} must use http or https, got "${parsed.protocol}".`);
            }
        }
    }
    constructor(container, options) {
        super(container, options);
        this.logger_ = container.logger;
        this.options_ = options;
        this.debug_ =
            options.debug ||
                process.env.NODE_ENV === "development" ||
                process.env.NODE_ENV === "test" ||
                false;
        this.client_ = new sumup_client_1.SumUpClient(options);
        // Strip any trailing slash(es) so we never emit `https://host//hooks/...`,
        // which can fail to match Medusa's webhook route.
        this.webhookUrl_ =
            options.medusaUrl.replace(/\/+$/, "") + "/hooks/payment/sumup_sumup";
        // Build the allow-list for per-session redirect_url overrides. Defaults to
        // the configured redirectUrl's own host when no explicit list is given.
        this.allowedRedirectHosts_ = new Set();
        try {
            this.allowedRedirectHosts_.add(new URL(options.redirectUrl).host.toLowerCase());
        }
        catch {
            // validateOptions already guarantees a parseable URL; ignore defensively.
        }
        for (const host of options.redirectUrlAllowedHosts ?? []) {
            if (typeof host === "string" && host.trim() !== "") {
                this.allowedRedirectHosts_.add(host.trim().toLowerCase());
            }
        }
    }
    /**
     * Resolves the redirect URL for a checkout. If the request supplies
     * `data.redirect_url`, it is honoured ONLY when its host is in the configured
     * allow-list; otherwise it is rejected (open-redirect protection). Falls back
     * to the statically configured redirectUrl when no override is present.
     */
    resolveRedirectUrl(dataRedirect, ctx) {
        if (dataRedirect === undefined || dataRedirect === null) {
            return this.options_.redirectUrl;
        }
        if (typeof dataRedirect !== "string" || dataRedirect.trim() === "") {
            throw new utils_1.MedusaError(utils_1.MedusaError.Types.INVALID_DATA, `${ctx}: redirect_url must be a non-empty string when provided.`);
        }
        let parsed;
        try {
            parsed = new URL(dataRedirect);
        }
        catch {
            throw new utils_1.MedusaError(utils_1.MedusaError.Types.INVALID_DATA, `${ctx}: redirect_url is not a valid absolute URL.`);
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            throw new utils_1.MedusaError(utils_1.MedusaError.Types.INVALID_DATA, `${ctx}: redirect_url must use http or https.`);
        }
        if (!this.allowedRedirectHosts_.has(parsed.host.toLowerCase())) {
            throw new utils_1.MedusaError(utils_1.MedusaError.Types.INVALID_DATA, `${ctx}: redirect_url host "${parsed.host}" is not allowed.`);
        }
        return parsed.toString();
    }
    /**
     * Builds SumUp `personal_details` from logged-in customer context, falling
     * back to guest fields in `data`. Returns undefined when nothing is present.
     */
    static buildPersonalDetails(customer, data) {
        const first = customer?.first_name ?? data?.first_name;
        const last = customer?.last_name ?? data?.last_name;
        const email = customer?.email ?? data?.email;
        if (!first && !last && !email)
            return undefined;
        return {
            ...(first && { first_name: first }),
            ...(last && { last_name: last }),
            ...(email && { email }),
        };
    }
    // ── Input validators ──────────────────────────────────────────────────────
    /**
     * Asserts that `amount` is a positive finite number and returns it as a
     * parsed float.  Throws INVALID_DATA otherwise.
     */
    static assertAmount(amount, ctx) {
        // Use Number() (not parseFloat) so partially-numeric junk like "12abc"
        // is rejected instead of silently becoming 12.
        // Medusa also passes BigNumber instances and raw `{ value, precision }`
        // objects, e.g. when it refunds automatically because the cart could not
        // be completed after the payment.
        const n = typeof amount === "object" && amount !== null
            ? SumUpProviderService.bigNumberToNumber(amount)
            : Number(String(amount).trim());
        if (!Number.isFinite(n) || n <= 0) {
            throw new utils_1.MedusaError(utils_1.MedusaError.Types.INVALID_DATA, `${ctx}: amount must be a positive finite number, got "${amount}"`);
        }
        // Quantise to 2-decimal minor units so float noise (e.g. 19.990000000002)
        // is never sent to SumUp or used as a refund cap. SumUp's supported
        // currencies are all 2-decimal.
        return Math.round((n + Number.EPSILON) * 100) / 100;
    }
    static bigNumberToNumber(value) {
        try {
            return new utils_1.BigNumber(value).numeric;
        }
        catch {
            return Number.NaN;
        }
    }
    /**
     * Asserts that `code` is a valid ISO-4217 format (3 alpha chars), normalises
     * to uppercase, and returns it.  Throws INVALID_DATA otherwise.
     */
    static assertCurrency(code, ctx) {
        const upper = typeof code === "string" ? code.toUpperCase().trim() : "";
        if (!CURRENCY_RE.test(upper)) {
            throw new utils_1.MedusaError(utils_1.MedusaError.Types.INVALID_DATA, `${ctx}: currency_code must be a 3-letter ISO-4217 code, got "${code}"`);
        }
        return upper;
    }
    /**
     * Compares a SumUp checkout with the amount/currency stored in the session
     * data at initiate/update time. Returns a description of the mismatch, or
     * null when they match. Sessions created before 0.2.1 carry no amount and
     * are not checked.
     */
    static amountMismatch(checkout, data) {
        const expectedAmount = data?.amount;
        const expectedCurrency = data?.currency;
        if (expectedAmount === undefined || expectedAmount === null)
            return null;
        const expected = Math.round(Number(expectedAmount) * 100);
        const paid = Math.round(Number(checkout.amount) * 100);
        if (!Number.isFinite(expected) || expected !== paid) {
            return `checkout amount ${checkout.amount} does not match session amount ${expectedAmount}`;
        }
        if (typeof expectedCurrency === "string" &&
            expectedCurrency.toUpperCase() !== String(checkout.currency).toUpperCase()) {
            return `checkout currency ${checkout.currency} does not match session currency ${expectedCurrency}`;
        }
        return null;
    }
    /**
     * The transaction that carries the money. `transactions` lists every payment
     * attempt, so after a declined card and a successful retry the first entry is
     * the failed one; refunding that would be rejected by SumUp.
     */
    static paidTransaction(checkout) {
        const transactions = checkout?.transactions ?? [];
        return (transactions.find((t) => t.status === "SUCCESSFUL") ??
            transactions.find((t) => t.id === checkout?.transaction_id) ??
            // Already (partially) refunded, or a status SumUp adds later.
            transactions.find((t) => t.status !== "FAILED" && t.status !== "CANCELLED"));
    }
    /** The money of a PAID checkout has been returned completely. */
    static isRefunded(checkout) {
        const transactions = checkout.transactions ?? [];
        return (transactions.some((t) => t.status === "REFUNDED") &&
            !transactions.some((t) => t.status === "SUCCESSFUL"));
    }
    /**
     * Asserts that `id` is a non-empty string and returns it trimmed.
     * Throws INVALID_DATA otherwise.
     */
    static assertExternalId(id, ctx) {
        if (typeof id !== "string" || id.trim() === "") {
            throw new utils_1.MedusaError(utils_1.MedusaError.Types.INVALID_DATA, `${ctx}: checkout ID is required`);
        }
        return id.trim();
    }
    /**
     * Translates a SumUpClientError into the most appropriate MedusaError type
     * so callers receive structured, actionable errors rather than raw HTTP
     * status text.  Always throws.
     */
    rethrowAsMedusaError(error, ctx) {
        if (error instanceof types_1.SumUpClientError) {
            switch (error.type) {
                case "auth":
                    throw new utils_1.MedusaError(utils_1.MedusaError.Types.UNAUTHORIZED, `SumUp authentication failed in ${ctx}. Verify your API key.`);
                case "not_found":
                    throw new utils_1.MedusaError(utils_1.MedusaError.Types.NOT_FOUND, `SumUp resource not found in ${ctx}.`);
                case "validation":
                    throw new utils_1.MedusaError(utils_1.MedusaError.Types.INVALID_DATA, `SumUp rejected the request in ${ctx}: ${error.message}`);
                case "conflict":
                    throw new utils_1.MedusaError(utils_1.MedusaError.Types.CONFLICT, `SumUp conflict in ${ctx}: ${error.message}`);
                case "rate_limit":
                    throw new utils_1.MedusaError(utils_1.MedusaError.Types.UNEXPECTED_STATE, `SumUp rate limit exceeded in ${ctx}. Please retry later.`);
                // network / timeout / server: re-throw as-is with a clear prefix
                default: {
                    const wrapped = new Error(`SumUp ${error.type} error in ${ctx}: ${error.message}`);
                    throw wrapped;
                }
            }
        }
        throw error;
    }
    /**
     * Creates a new SumUp checkout for the payment session.
     */
    async initiatePayment(input) {
        const ctx = "initiatePayment";
        // ── Input validation ────────────────────────────────────────────
        const amount = SumUpProviderService.assertAmount(input.amount, ctx);
        const currency = SumUpProviderService.assertCurrency(input.currency_code, ctx);
        const { context } = input;
        try {
            const checkoutReference = input.data?.session_id ?? crypto.randomUUID();
            if (!input.data?.session_id) {
                this.logger_.warn("SumUp: data.session_id is missing — using random UUID as checkout_reference. " +
                    "Webhook-based status updates may not work correctly.");
            }
            // Merge guest data (from cart shipping address) with logged-in customer
            // context; context.customer takes precedence when present.
            const personalDetails = SumUpProviderService.buildPersonalDetails(context?.customer, input.data);
            const redirectUrl = this.resolveRedirectUrl(input.data?.redirect_url, ctx);
            const checkout = await this.client_.createCheckout({
                checkout_reference: checkoutReference,
                amount,
                currency,
                merchant_code: this.options_.merchantCode,
                description: input.data?.description || "SumUp payment via Medusa",
                return_url: this.webhookUrl_,
                redirect_url: redirectUrl,
                ...(personalDetails && { personal_details: personalDetails }),
            });
            this.debug_ &&
                this.logger_.info(`SumUp checkout ${checkout.id} created with amount ${amount} ${currency}`);
            return {
                id: checkout.id,
                data: {
                    id: checkout.id,
                    checkout_reference: checkoutReference,
                    idempotency_key: context?.idempotency_key,
                    // Remembered so authorizePayment can verify the paid checkout is
                    // the one created for this session's amount.
                    amount,
                    currency,
                },
            };
        }
        catch (error) {
            this.logger_.error(`Error in ${ctx}: ${error.message}`);
            this.rethrowAsMedusaError(error, ctx);
        }
    }
    /**
     * Checks the SumUp checkout status to authorize the payment.
     * SumUp auto-captures — when the checkout is PAID we return AUTHORIZED
     * so that Medusa can proceed to capture (which is a no-op verification).
     */
    async authorizePayment(input) {
        const ctx = "authorizePayment";
        const externalId = SumUpProviderService.assertExternalId(input.data?.id, ctx);
        try {
            const checkout = await this.client_.getCheckout(externalId);
            const sumupStatus = checkout.status;
            const transaction = SumUpProviderService.paidTransaction(checkout);
            switch (sumupStatus) {
                case "PAID": {
                    // Never accept a paid checkout whose amount or currency differs
                    // from what this session asked for (e.g. a checkout created for an
                    // earlier, cheaper cart).
                    const mismatch = SumUpProviderService.isRefunded(checkout)
                        ? "has already been refunded"
                        : SumUpProviderService.amountMismatch(checkout, input.data);
                    if (mismatch) {
                        this.logger_.error(`SumUp payment ${externalId} is PAID but ${mismatch} — refusing to authorize`);
                        return {
                            data: input.data,
                            status: utils_1.PaymentSessionStatus.ERROR,
                        };
                    }
                    // SumUp auto-captures: the funds are already taken by the time a
                    // checkout is PAID. Report CAPTURED (not AUTHORIZED) so the order's
                    // payment is marked captured immediately on the storefront path,
                    // without depending on a later webhook. This matches getPaymentStatus,
                    // which also maps PAID → CAPTURED.
                    this.debug_ &&
                        this.logger_.info(`SumUp payment ${externalId} is PAID — returning CAPTURED`);
                    return {
                        data: {
                            ...input.data,
                            transaction_id: transaction?.id,
                            transaction_code: transaction?.transaction_code,
                        },
                        status: utils_1.PaymentSessionStatus.CAPTURED,
                    };
                }
                case "PENDING":
                    this.debug_ &&
                        this.logger_.info(`SumUp payment ${externalId} is still PENDING`);
                    return {
                        data: input.data,
                        status: utils_1.PaymentSessionStatus.PENDING,
                    };
                case "FAILED":
                    return {
                        data: input.data,
                        status: utils_1.PaymentSessionStatus.ERROR,
                    };
                case "EXPIRED":
                    return {
                        data: input.data,
                        status: utils_1.PaymentSessionStatus.CANCELED,
                    };
                default:
                    this.logger_.warn(`SumUp payment ${externalId} returned unknown status "${sumupStatus}" — treating as PENDING`);
                    return {
                        data: input.data,
                        status: utils_1.PaymentSessionStatus.PENDING,
                    };
            }
        }
        catch (error) {
            this.logger_.error(`Error in ${ctx} for ${externalId}: ${error.message}`);
            this.rethrowAsMedusaError(error, ctx);
        }
    }
    /**
     * SumUp auto-captures payments. This verifies the checkout is PAID.
     */
    async capturePayment(input) {
        const ctx = "capturePayment";
        const externalId = SumUpProviderService.assertExternalId(input.data?.id, ctx);
        try {
            const checkout = await this.client_.getCheckout(externalId);
            if (checkout.status !== "PAID") {
                throw new utils_1.MedusaError(utils_1.MedusaError.Types.PAYMENT_AUTHORIZATION_ERROR, `Cannot capture: SumUp checkout status is ${checkout.status}, not PAID.`);
            }
            const mismatch = SumUpProviderService.amountMismatch(checkout, input.data);
            if (mismatch) {
                throw new utils_1.MedusaError(utils_1.MedusaError.Types.PAYMENT_AUTHORIZATION_ERROR, `Cannot capture SumUp checkout ${externalId}: ${mismatch}.`);
            }
            const transaction = SumUpProviderService.paidTransaction(checkout);
            if (!transaction) {
                // PAID but no usable transaction — log a warning and proceed;
                // SumUp sometimes omits this on freshly completed checkouts.
                this.logger_.warn(`SumUp checkout ${externalId} is PAID but has no successful transaction. ` +
                    "transaction_id will not be available.");
                return { data: { ...input.data } };
            }
            this.debug_ &&
                this.logger_.info(`SumUp payment ${externalId} capture confirmed`);
            return {
                data: {
                    ...input.data,
                    transaction_id: transaction.id,
                    transaction_code: transaction.transaction_code,
                },
            };
        }
        catch (error) {
            this.logger_.error(`Error in ${ctx} for ${externalId}: ${error.message}`);
            this.rethrowAsMedusaError(error, ctx);
        }
    }
    /**
     * Refunds a captured SumUp payment.
     */
    async refundPayment(input) {
        const ctx = "refundPayment";
        // Validate refund amount first — before any API call.
        const refundAmount = SumUpProviderService.assertAmount(input.amount, ctx);
        const externalId = input.data?.id;
        let transactionId = input.data?.transaction_id;
        try {
            // Resolve the authoritative captured transaction from the checkout when
            // we can. This lets us (a) discover the transaction_id if it isn't in
            // `data` and (b) cap the refund at the captured amount — on BOTH the
            // "id already known" and "look it up" paths, not just the latter.
            let capturedAmount;
            if (externalId) {
                let checkout;
                try {
                    checkout = await this.client_.getCheckout(externalId);
                }
                catch (error) {
                    // If we already have a transaction_id we can still refund without
                    // the client-side cap (SumUp enforces it server-side). Without one
                    // we cannot proceed.
                    if (!transactionId) {
                        this.logger_.error(`Error in ${ctx} looking up checkout ${externalId}: ${error.message}`);
                        this.rethrowAsMedusaError(error, ctx);
                    }
                    this.logger_.warn(`Could not look up checkout ${externalId} to cap refund (${error.message}); ` +
                        "proceeding with known transaction_id.");
                }
                const txn = SumUpProviderService.paidTransaction(checkout);
                if (txn) {
                    // The checkout is authoritative: session data written before 0.2.2
                    // may hold the ID of a declined attempt.
                    transactionId = txn.id;
                    if (typeof txn.amount === "number")
                        capturedAmount = txn.amount;
                }
                else if (!transactionId) {
                    throw new utils_1.MedusaError(utils_1.MedusaError.Types.INVALID_DATA, `Cannot refund: checkout ${externalId} has no completed transactions.`);
                }
            }
            if (!transactionId) {
                throw new utils_1.MedusaError(utils_1.MedusaError.Types.INVALID_DATA, "Cannot refund: no transaction_id found in payment data.");
            }
            // Guard against refunding more than was originally captured.
            // NOTE: this caps against the original captured amount, not the
            // remaining refundable balance — prior partial refunds are not
            // subtracted here (SumUp still enforces the true balance server-side).
            if (capturedAmount !== undefined && refundAmount > capturedAmount) {
                throw new utils_1.MedusaError(utils_1.MedusaError.Types.INVALID_DATA, `Cannot refund ${refundAmount}: exceeds captured transaction amount of ${capturedAmount}.`);
            }
            await this.client_.refundTransaction(transactionId, refundAmount);
            this.debug_ &&
                this.logger_.info(`SumUp refund for transaction ${transactionId} created with amount ${refundAmount}`);
            return {
                data: {
                    ...input.data,
                    transaction_id: transactionId,
                },
            };
        }
        catch (error) {
            this.logger_.error(`Error in ${ctx} for ${transactionId ?? externalId}: ${error.message}`);
            this.rethrowAsMedusaError(error, ctx);
        }
    }
    /**
     * Cancels a pending SumUp checkout by deactivating it.
     */
    async cancelPayment(input) {
        const externalId = input.data?.id;
        try {
            if (externalId) {
                const checkout = await this.client_.getCheckout(externalId);
                if (checkout.status === "EXPIRED") {
                    this.debug_ &&
                        this.logger_.info(`SumUp checkout ${externalId} is already expired, no need to cancel`);
                    return { data: input.data };
                }
                if (checkout.status === "PAID") {
                    // A PAID checkout has already captured funds and cannot be
                    // deactivated — cancelling it would misrepresent a completed
                    // payment. Surface this clearly; the correct remedy is a refund.
                    this.logger_.warn(`SumUp checkout ${externalId} is already PAID and cannot be cancelled. ` +
                        "Issue a refund instead if the order is being voided.");
                    throw new utils_1.MedusaError(utils_1.MedusaError.Types.NOT_ALLOWED, `Cannot cancel SumUp checkout ${externalId}: it is already PAID. Refund it instead.`);
                }
                await this.client_.deactivateCheckout(externalId);
            }
            this.debug_ &&
                this.logger_.info(`SumUp payment ${externalId} cancelled`);
            return {
                data: input.data,
            };
        }
        catch (error) {
            // Deliberate business-rule errors (e.g. "already PAID") must propagate —
            // only transient/deactivation failures are swallowed as best-effort.
            if (error instanceof utils_1.MedusaError) {
                throw error;
            }
            this.logger_.warn(`Could not cancel SumUp checkout ${externalId}: ${error.message}`);
            return { data: input.data };
        }
    }
    /**
     * Deletes a payment session. Equivalent to cancellation for SumUp, except
     * that a fully refunded checkout may go: Medusa replaces the session after an
     * automatic refund. If that failed, the cart would keep an "authorized"
     * session whose money has already been returned.
     */
    async deletePayment(input) {
        const externalId = input.data?.id;
        if (typeof externalId === "string" && externalId) {
            const checkout = await this.client_
                .getCheckout(externalId)
                .catch(() => undefined);
            if (checkout && SumUpProviderService.isRefunded(checkout)) {
                return { data: input.data };
            }
        }
        return this.cancelPayment(input);
    }
    /**
     * Retrieves the full checkout data from SumUp.
     */
    async retrievePayment(input) {
        const ctx = "retrievePayment";
        const externalId = SumUpProviderService.assertExternalId(input.data?.id, ctx);
        try {
            const data = await this.client_.getCheckout(externalId);
            return { data: data };
        }
        catch (error) {
            this.logger_.error(`Error in ${ctx} for ${externalId}: ${error.message}`);
            this.rethrowAsMedusaError(error, ctx);
        }
    }
    /**
     * Maps SumUp checkout status to Medusa PaymentSessionStatus.
     */
    async getPaymentStatus(input) {
        const ctx = "getPaymentStatus";
        const externalId = SumUpProviderService.assertExternalId(input.data?.id, ctx);
        try {
            const checkout = await this.client_.getCheckout(externalId);
            const status = checkout.status;
            const mappedStatus = SUMUP_STATUS_MAP[status] ?? utils_1.PaymentSessionStatus.PENDING;
            if (!SUMUP_STATUS_MAP[status]) {
                this.logger_.warn(`SumUp checkout ${externalId} returned unknown status "${status}" — defaulting to PENDING`);
            }
            this.debug_ &&
                this.logger_.debug(`SumUp checkout ${externalId} status: ${status} (mapped to: ${mappedStatus})`);
            return { status: mappedStatus };
        }
        catch (error) {
            this.logger_.error(`Error in ${ctx} for ${externalId}: ${error.message}`);
            this.rethrowAsMedusaError(error, ctx);
        }
    }
    /**
     * SumUp does not support modifying a checkout after creation.
     * We cancel the old checkout and create a new one with the updated amount.
     */
    async updatePayment(input) {
        const ctx = "updatePayment";
        // ── Input validation ────────────────────────────────────────────
        const amount = SumUpProviderService.assertAmount(input.amount, ctx);
        const currency = SumUpProviderService.assertCurrency(input.currency_code, ctx);
        const externalId = input.data?.id;
        try {
            // Refuse to recreate over an already-PAID checkout. If the customer paid
            // the current checkout in the race window just before this update, silently
            // deactivating it and creating a new payable checkout would orphan the
            // captured funds (and risk a double charge). Surface a conflict instead.
            if (externalId) {
                let existing;
                try {
                    existing = await this.client_.getCheckout(externalId);
                }
                catch (error) {
                    // Lookup failed (e.g. transient/not_found). Fall back to the
                    // best-effort recreate rather than blocking a legitimate update.
                    this.logger_.warn(`Could not verify checkout ${externalId} status before update (${error.message}); proceeding with recreate.`);
                }
                if (existing?.status === "PAID") {
                    throw new utils_1.MedusaError(utils_1.MedusaError.Types.CONFLICT, `Cannot update SumUp checkout ${externalId}: it is already PAID. ` +
                        "Refund it before changing the amount.");
                }
                // Cancel the existing checkout (best-effort; may already be expired)
                try {
                    await this.client_.deactivateCheckout(externalId);
                }
                catch {
                    // Ignore — checkout may already be in a terminal state
                }
            }
            // Create a new checkout with the updated amount
            const checkoutReference = input.data?.session_id ??
                input.data?.checkout_reference ??
                crypto.randomUUID();
            // Carry personal_details and the (validated) redirect_url across the
            // recreate so an amount/cart update doesn't silently drop them.
            const personalDetails = SumUpProviderService.buildPersonalDetails(input.context?.customer, input.data);
            const redirectUrl = this.resolveRedirectUrl(input.data?.redirect_url, ctx);
            const checkout = await this.client_.createCheckout({
                checkout_reference: checkoutReference,
                amount,
                currency,
                merchant_code: this.options_.merchantCode,
                description: input.data?.description ||
                    "SumUp payment via Medusa",
                return_url: this.webhookUrl_,
                redirect_url: redirectUrl,
                ...(personalDetails && { personal_details: personalDetails }),
            });
            this.debug_ &&
                this.logger_.info(`SumUp checkout updated: old=${externalId} → new=${checkout.id} (amount: ${amount} ${currency})`);
            return {
                data: {
                    id: checkout.id,
                    checkout_reference: checkoutReference,
                    idempotency_key: input.context?.idempotency_key,
                    amount,
                    currency,
                },
            };
        }
        catch (error) {
            this.logger_.error(`Error in ${ctx} for ${externalId}: ${error.message}`);
            this.rethrowAsMedusaError(error, ctx);
        }
    }
    /**
     * Processes SumUp webhook events.
     * SumUp does NOT sign webhooks — we always verify by calling the API.
     */
    async getWebhookActionAndData(payload) {
        const ctx = "getWebhookActionAndData";
        const { data } = payload;
        // Validate that the payload carries a checkout ID before hitting the API.
        const checkoutId = data?.id;
        if (!checkoutId || typeof checkoutId !== "string") {
            throw new utils_1.MedusaError(utils_1.MedusaError.Types.INVALID_DATA, "SumUp webhook payload is missing a checkout ID.");
        }
        try {
            // Always re-verify via the SumUp API — never trust the webhook body alone.
            const checkout = await this.client_.getCheckout(checkoutId);
            const session_id = checkout.checkout_reference;
            const transaction = SumUpProviderService.paidTransaction(checkout);
            // Guard the amount: BigNumber(undefined/NaN) would throw and abort the
            // whole webhook. Fall back to the transaction amount, then to 0.
            const rawAmount = typeof checkout.amount === "number" && Number.isFinite(checkout.amount)
                ? checkout.amount
                : typeof transaction?.amount === "number" &&
                    Number.isFinite(transaction.amount)
                    ? transaction.amount
                    : undefined;
            if (rawAmount === undefined) {
                this.logger_.warn(`SumUp webhook: checkout ${checkoutId} has no usable amount; defaulting to 0.`);
            }
            const amount = new utils_1.BigNumber(rawAmount ?? 0);
            const baseData = {
                session_id,
                amount,
                transaction_id: transaction?.id,
                transaction_code: transaction?.transaction_code,
            };
            switch (checkout.status) {
                case "PAID":
                    // SumUp may notify again about a refunded checkout; processing it as
                    // a payment would capture and refund in circles.
                    if (SumUpProviderService.isRefunded(checkout)) {
                        return { action: utils_1.PaymentActions.NOT_SUPPORTED, data: baseData };
                    }
                    return {
                        action: utils_1.PaymentActions.SUCCESSFUL,
                        data: baseData,
                    };
                case "FAILED":
                    return {
                        action: utils_1.PaymentActions.FAILED,
                        data: baseData,
                    };
                case "EXPIRED":
                    return {
                        action: utils_1.PaymentActions.CANCELED,
                        data: baseData,
                    };
                case "PENDING":
                    return {
                        action: utils_1.PaymentActions.PENDING,
                        data: baseData,
                    };
                default:
                    this.logger_.warn(`SumUp webhook: checkout ${checkoutId} has unknown status "${checkout.status}"`);
                    return {
                        action: utils_1.PaymentActions.NOT_SUPPORTED,
                        data: baseData,
                    };
            }
        }
        catch (error) {
            // The webhook is public and unsigned: an ID SumUp doesn't know for this
            // merchant is not ours. Throwing would make Medusa retry it.
            if (error instanceof types_1.SumUpClientError && error.type === "not_found") {
                this.logger_.warn("SumUp webhook: ignoring a checkout ID that does not exist for this merchant.");
                return { action: utils_1.PaymentActions.NOT_SUPPORTED };
            }
            this.logger_.error(`Error in ${ctx} for checkout ${checkoutId}: ${error.message}`);
            // Attempt graceful degradation: if we can classify the error (e.g. auth
            // failure), surface it.  Otherwise re-throw so Medusa can retry.
            this.rethrowAsMedusaError(error, ctx);
        }
    }
}
SumUpProviderService.identifier = "sumup";
exports.default = SumUpProviderService;
//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoic3VtdXAtcHJvdmlkZXIuanMiLCJzb3VyY2VSb290IjoiIiwic291cmNlcyI6WyIuLi8uLi8uLi8uLi8uLi8uLi9zcmMvcHJvdmlkZXJzL3N1bXVwL2NvcmUvc3VtdXAtcHJvdmlkZXIudHMiXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6Ijs7QUFNQSxxREFNbUM7QUFxQm5DLGlEQUE2QztBQUM3QyxvQ0FBNEM7QUFZNUMsMENBQTBDO0FBQzFDLE1BQU0sV0FBVyxHQUFHLFlBQVksQ0FBQztBQUVqQyxNQUFNLGdCQUFnQixHQUFzRDtJQUMxRSxPQUFPLEVBQUUsNEJBQW9CLENBQUMsT0FBTztJQUNyQyxJQUFJLEVBQUUsNEJBQW9CLENBQUMsUUFBUTtJQUNuQyxNQUFNLEVBQUUsNEJBQW9CLENBQUMsS0FBSztJQUNsQyxPQUFPLEVBQUUsNEJBQW9CLENBQUMsUUFBUTtDQUN2QyxDQUFDO0FBRUYsTUFBTSxvQkFBcUIsU0FBUSwrQkFBdUI7SUFXeEQsTUFBTSxDQUFDLGVBQWUsQ0FBQyxPQUFnQztRQUNyRCxJQUFJLENBQUMsT0FBTyxDQUFDLE1BQU0sSUFBSSxPQUFPLE9BQU8sQ0FBQyxNQUFNLEtBQUssUUFBUSxFQUFFLENBQUM7WUFDMUQsTUFBTSxJQUFJLG1CQUFXLENBQ25CLG1CQUFXLENBQUMsS0FBSyxDQUFDLFlBQVksRUFDOUIscUNBQXFDLENBQ3RDLENBQUM7UUFDSixDQUFDO1FBQ0QsSUFBSSxDQUFDLE9BQU8sQ0FBQyxZQUFZLElBQUksT0FBTyxPQUFPLENBQUMsWUFBWSxLQUFLLFFBQVEsRUFBRSxDQUFDO1lBQ3RFLE1BQU0sSUFBSSxtQkFBVyxDQUNuQixtQkFBVyxDQUFDLEtBQUssQ0FBQyxZQUFZLEVBQzlCLGlEQUFpRCxDQUNsRCxDQUFDO1FBQ0osQ0FBQztRQUNELElBQUksQ0FBQyxPQUFPLENBQUMsU0FBUyxJQUFJLE9BQU8sT0FBTyxDQUFDLFNBQVMsS0FBSyxRQUFRLEVBQUUsQ0FBQztZQUNoRSxNQUFNLElBQUksbUJBQVcsQ0FDbkIsbUJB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