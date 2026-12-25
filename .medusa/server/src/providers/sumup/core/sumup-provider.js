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
    /**
     * The money of a PAID checkout has been returned. SumUp also reports partial
     * refunds as REFUNDED; either way the checkout must not pay for an order again.
     */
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
     *
     * Succeeds only when no money can be attached to the checkout any more.
     * Medusa forgets the session afterwards, so a payment that is overlooked here
     * would end up without an order, refund or trace.
     */
    async cancelPayment(input) {
        const ctx = "cancelPayment";
        const externalId = input.data?.id;
        const done = { data: input.data };
        if (!externalId)
            return done;
        const checkout = await this.findCheckout(externalId, ctx);
        if (!checkout || checkout.status === "EXPIRED")
            return done;
        this.assertNotPaid(checkout);
        try {
            await this.client_.deactivateCheckout(externalId);
        }
        catch (error) {
            // Paid in the meantime, or already in a final state. Only a checkout
            // that is known to be closed may be forgotten.
            this.logger_.warn(`Could not deactivate SumUp checkout ${externalId}: ${error.message}`);
            const latest = await this.findCheckout(externalId, ctx);
            if (latest)
                this.assertNotPaid(latest);
            if (latest?.status === "PENDING")
                this.rethrowAsMedusaError(error, ctx);
        }
        this.debug_ && this.logger_.info(`SumUp payment ${externalId} cancelled`);
        return done;
    }
    /** The checkout, or undefined when SumUp doesn't know it. Throws otherwise. */
    async findCheckout(id, ctx) {
        try {
            return await this.client_.getCheckout(id);
        }
        catch (error) {
            if (error instanceof types_1.SumUpClientError && error.type === "not_found") {
                return undefined;
            }
            this.logger_.error(`Error in ${ctx} for ${id}: ${error.message}`);
            this.rethrowAsMedusaError(error, ctx);
        }
    }
    assertNotPaid(checkout) {
        if (checkout.status !== "PAID")
            return;
        // The funds are captured: cancelling would misrepresent a completed
        // payment. The correct remedy is a refund.
        this.logger_.warn(`SumUp checkout ${checkout.id} is already PAID and cannot be cancelled. ` +
            "Issue a refund instead if the order is being voided.");
        throw new utils_1.MedusaError(utils_1.MedusaError.Types.NOT_ALLOWED, `Cannot cancel SumUp checkout ${checkout.id}: it is already PAID. Refund it instead.`);
    }
    /**
     * Deletes a payment session. Equivalent to cancellation for SumUp, except
     * that a refunded checkout may go: Medusa replaces the session after an
     * automatic refund. If that failed, the cart would keep an "authorized"
     * session whose money has already been returned.
     */
    async deletePayment(input) {
        const externalId = input.data?.id;
        if (typeof externalId === "string" && externalId) {
            const checkout = await this.findCheckout(externalId, "deletePayment");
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