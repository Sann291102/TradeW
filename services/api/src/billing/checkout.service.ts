import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import type { BillingOrder, Prisma } from '@prisma/client';
import Stripe = require('stripe');
import { SENTINEL_TRIAL } from '@tradew/types';
import { PrismaService } from '../prisma/prisma.service';
import { EntitlementsService } from '../entitlements/entitlements.service';
import { EmailService } from '../mail/email.service';
import { NotificationService } from '../notification/notification.service';
import { StripeGateway } from './stripe.gateway';
import { StripeCustomerService } from './stripe-customer.service';
import { StripePriceService } from './stripe-price.service';
import { PaymentMethodsService } from './payment-methods.service';
import { CustomerService } from './customer.service';
import { toClientError, describeStripeError, isTaxNotConfiguredError } from './stripe-errors';
import { billingAudit } from './billing-audit';
import {
  BILLING_CURRENCY,
  BILLING_ITEMS,
  TRIAL_ITEM,
  TRIAL_PERIOD_KEY,
  billingItem,
  chargeFor,
  formatMinor,
  priceLabel,
  type BillingItem,
} from './billing.catalog';

export interface TaxLine {
  label: string;
  amountMinor: number;
  ratePercent: string | null;
  taxabilityReason: string | null;
}

export interface Quote {
  itemId: string;
  label: string;
  kind: BillingItem['kind'];
  currency: string;
  subtotalMinor: number;
  discountMinor: number;
  taxMinor: number;
  totalMinor: number;
  taxLines: TaxLine[];
  /** Plain-language note when tax is zero, so $0.00 is never ambiguous. */
  taxNote: string | null;
  taxCalculationId: string | null;
  billingAddressSummary: string;
  promotionCode: string | null;
}

export interface CreateCheckoutInput {
  itemId: string;
  /** One-time items only: keep the card for future purchases. */
  savePaymentMethod?: boolean;
  /** Pay with a saved card (must belong to the caller). */
  paymentMethodId?: string;
  /** Optional Stripe promotion code (e.g. LAUNCH20). */
  promotionCode?: string;
  /** Client-generated UUID, one per checkout attempt. Same key → same order. */
  idempotencyKey: string;
}

/**
 * Checkout. Two shapes, chosen by the catalog:
 *
 *  · RECURRING (Learning, Sentinel Pro 1/3/6 months): a Stripe Billing
 *    subscription created `default_incomplete` with `automatic_tax`, whose
 *    first invoice's PaymentIntent the browser confirms with the Payment
 *    Element. Renewals are charged by Stripe and arrive as `invoice.paid`.
 *  · ONE-TIME (the 7-day pass): a PaymentIntent whose amount is the total of a
 *    Stripe Tax calculation. `setup_future_usage` is set ONLY when the
 *    customer ticks "save this card".
 *
 * In both, every amount is computed here from the catalog in cents; the
 * request carries an item id, never a price. Orders are created `pending` and
 * become `paid` only in the webhook handler (`BillingFulfilmentService`).
 */
@Injectable()
export class CheckoutService {
  private readonly logger = new Logger(CheckoutService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: StripeGateway,
    private readonly customers: StripeCustomerService,
    private readonly prices: StripePriceService,
    private readonly paymentMethods: PaymentMethodsService,
    private readonly entitlements: EntitlementsService,
    customerProfile: CustomerService,
    @Optional() private readonly email?: EmailService,
    @Optional() private readonly notifications?: NotificationService,
  ) {
    // Re-price open one-time orders when the billing address changes.
    customerProfile.onBillingAddressChanged((userId) => this.recalculatePendingOrders(userId));
  }

  /** Public catalog: prices, mode, publishable key. No per-user state. */
  catalog() {
    return {
      currency: 'USD',
      billingEnabled: this.gateway.enabled,
      mode: this.gateway.mode,
      publishableKey: this.gateway.publishableKey,
      items: BILLING_ITEMS.map((i) => ({
        id: i.id,
        label: i.label,
        product: i.product,
        kind: i.kind,
        amountMinor: i.amountMinor,
        amountLabel: formatMinor(i.amountMinor),
        priceLabel: priceLabel(i),
        intervalCount: i.intervalCount ?? null,
        days: i.days ?? null,
        // Local-currency prices (e.g. Learning ₹499 for Indian billing
        // addresses). Which one applies is decided server-side at checkout.
        localPrices: (i.localPrices ?? []).map((l) => ({
          country: l.country,
          currency: l.currency.toUpperCase(),
          amountMinor: l.amountMinor,
          label: `${formatMinor(l.amountMinor, l.currency)}${i.kind === 'recurring' && i.intervalCount === 1 ? '/month' : ''}`,
        })),
      })),
      trial: {
        id: TRIAL_ITEM.id,
        label: TRIAL_ITEM.label,
        days: SENTINEL_TRIAL.days,
        amountMinor: TRIAL_ITEM.amountMinor,
        amountLabel: formatMinor(TRIAL_ITEM.amountMinor),
        dailyRateLabel: formatMinor(SENTINEL_TRIAL.dailyRate),
        discountPct: SENTINEL_TRIAL.discountPct,
      },
      taxNote: 'Sales tax is calculated from your billing address and added at checkout.',
      notice: this.gateway.enabled ? undefined : 'Payments are not enabled yet. No account can be charged.',
    };
  }

  async trialStatus(userId: string): Promise<{ eligible: boolean; reason: 'available' | 'already_claimed' | 'already_subscribed' }> {
    if (await this.hasClaimed(userId, TRIAL_ITEM)) return { eligible: false, reason: 'already_claimed' };
    const decision = await this.entitlements.check(userId, 'sentinel');
    if (decision.allowed) return { eligible: false, reason: 'already_subscribed' };
    return { eligible: true, reason: 'available' };
  }

  private item(itemId: string): BillingItem {
    const item = billingItem(itemId);
    if (!item) throw new BadRequestException('Unknown item.');
    return item;
  }

  private async billingAddress(userId: string) {
    const address = await this.prisma.customerAddress.findUnique({ where: { userId_kind: { userId, kind: 'billing' } } });
    if (!address) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'billing_address_required',
        message: 'Add your billing address first. Sales tax depends on where you are.',
      });
    }
    if (address.stripeSyncError) {
      // The address is saved locally but Stripe has not got it yet, so tax
      // would be computed from a stale (or missing) Stripe address. Try once
      // more now; refuse rather than charge tax for the wrong place.
      const ok = await this.customers.syncCustomer(userId).catch(() => false);
      if (!ok) {
        throw new BadRequestException({
          statusCode: 400,
          code: 'billing_address_not_synced',
          message: 'Your billing address has not reached the payment provider yet. Please try again in a moment.',
        });
      }
    }
    return address;
  }

  // ---------------------------------------------------------------- tax

  private async taxLinesFromCalculation(calc: Stripe.Tax.Calculation): Promise<TaxLine[]> {
    return calc.tax_breakdown
      .filter((b) => b.amount > 0 || b.taxability_reason !== 'not_collecting')
      .map((b) => ({
        label: [b.tax_rate_details.tax_type?.replace(/_/g, ' ').toUpperCase() ?? 'Tax', b.tax_rate_details.state, b.tax_rate_details.country]
          .filter(Boolean)
          .join(' · '),
        amountMinor: b.amount,
        ratePercent: b.tax_rate_details.percentage_decimal ?? null,
        taxabilityReason: b.taxability_reason ?? null,
      }));
  }

  private async taxLinesFromInvoice(invoice: Stripe.Invoice): Promise<TaxLine[]> {
    const lines: TaxLine[] = [];
    for (const t of invoice.total_taxes ?? []) {
      let label = 'Sales tax';
      let ratePercent: string | null = null;
      const rateId = t.tax_rate_details?.tax_rate;
      if (rateId) {
        const rate = await this.gateway.stripe.taxRates.retrieve(rateId).catch(() => null);
        if (rate) {
          label = [rate.display_name, rate.jurisdiction].filter(Boolean).join(' · ');
          ratePercent = rate.percentage != null ? String(rate.percentage) : null;
        }
      }
      lines.push({ label, amountMinor: t.amount, ratePercent, taxabilityReason: t.taxability_reason ?? null });
    }
    return lines;
  }

  private taxNote(taxMinor: number, lines: TaxLine[]): string | null {
    if (taxMinor > 0) return null;
    const reason = lines[0]?.taxabilityReason;
    if (reason === 'not_collecting') return 'No sales tax: TradeW is not registered to collect tax in your location.';
    if (reason === 'product_exempt' || reason === 'not_subject_to_tax') return 'No sales tax applies to this purchase in your location.';
    return 'No sales tax was calculated for your location.';
  }

  /** Tax calculation for a one-time item, from the customer's billing address. */
  private async calculateOneTimeTax(customerId: string, item: BillingItem, amountMinor = item.amountMinor): Promise<Stripe.Tax.Calculation> {
    return this.gateway.stripe.tax.calculations.create({
      currency: item.currency,
      // The customer's address (synced from the billing address) is the tax
      // location. Stripe takes `customer` OR `customer_details`, never both.
      customer: customerId,
      line_items: [
        { amount: amountMinor, quantity: 1, reference: item.id, tax_code: this.prices.taxCodeFor(item), tax_behavior: 'exclusive' },
      ],
    });
  }

  private async resolvePromotionCode(
    rawCode: string | undefined,
    subtotalMinor: number,
    currency: string,
  ): Promise<{ promoId: string; code: string; discountMinor: number } | null> {
    const code = rawCode?.trim();
    if (!code) return null;
    const found = await this.gateway.stripe.promotionCodes.list({
      code,
      active: true,
      limit: 1,
      expand: ['data.promotion.coupon'],
    });
    const promo = found.data[0];
    if (!promo || !promo.active) throw new BadRequestException('Invalid or expired promotion code.');
    if (promo.expires_at && promo.expires_at * 1000 < Date.now()) {
      throw new BadRequestException('This promotion code has expired.');
    }
    if (promo.max_redemptions != null && promo.times_redeemed >= promo.max_redemptions) {
      throw new BadRequestException('This promotion code is no longer available.');
    }
    const rawCoupon = (promo as unknown as { promotion?: { coupon?: Stripe.Coupon | string }; coupon?: Stripe.Coupon }).promotion?.coupon
      ?? (promo as unknown as { coupon?: Stripe.Coupon }).coupon;
    const coupon = typeof rawCoupon === 'string'
      ? await this.gateway.stripe.coupons.retrieve(rawCoupon)
      : rawCoupon;
    if (!coupon || !coupon.valid) throw new BadRequestException('This promotion code is no longer valid.');

    let discountMinor = 0;
    if (coupon.percent_off != null) {
      discountMinor = Math.round((subtotalMinor * coupon.percent_off) / 100);
    } else if (coupon.amount_off != null) {
      if ((coupon.currency ?? '').toLowerCase() !== currency.toLowerCase()) {
        throw new BadRequestException(`This promotion code only applies to ${coupon.currency?.toUpperCase()} orders.`);
      }
      discountMinor = Math.min(subtotalMinor, coupon.amount_off);
    }
    return { promoId: promo.id, code: promo.code, discountMinor };
  }

  /** Server-calculated price, tax and total for one item. Nothing is charged. */
  async quote(userId: string, itemId: string, promotionCode?: string): Promise<Quote> {
    const item = this.item(itemId);
    const address = await this.billingAddress(userId);
    const summary = [address.line1, address.city, address.state, address.postalCode, address.country].filter(Boolean).join(', ');
    try {
      const customerId = await this.customers.ensureCustomer(userId);
      if (item.kind === 'one_time') {
        const promo = await this.resolvePromotionCode(promotionCode, item.amountMinor, item.currency);
        const discounted = Math.max(50, item.amountMinor - (promo?.discountMinor ?? 0));
        try {
          const calc = await this.calculateOneTimeTax(customerId, item, promo ? discounted : item.amountMinor);
          const taxLines = await this.taxLinesFromCalculation(calc);
          return {
            itemId: item.id,
            label: item.label,
            kind: item.kind,
            currency: item.currency,
            subtotalMinor: item.amountMinor,
            discountMinor: promo ? item.amountMinor - discounted : 0,
            taxMinor: calc.tax_amount_exclusive,
            totalMinor: calc.amount_total,
            taxLines,
            taxNote: this.taxNote(calc.tax_amount_exclusive, taxLines),
            taxCalculationId: calc.id ?? null,
            billingAddressSummary: summary,
            promotionCode: promo?.code ?? null,
          };
        } catch (err) {
          if (this.gateway.mode === 'test' && isTaxNotConfiguredError(err)) {
            this.logger.warn('Stripe Tax not configured in Test Mode; quoting $0.00 tax fallback.');
            return {
              itemId: item.id,
              label: item.label,
              kind: item.kind,
              currency: item.currency,
              subtotalMinor: item.amountMinor,
              discountMinor: promo ? item.amountMinor - discounted : 0,
              taxMinor: 0,
              totalMinor: promo ? discounted : item.amountMinor,
              taxLines: [],
              taxNote: 'Test mode: Stripe Tax head office address is not configured yet ($0.00 tax estimate).',
              taxCalculationId: null,
              billingAddressSummary: summary,
              promotionCode: promo?.code ?? null,
            };
          }
          throw err;
        }
      }
      const price = await this.prices.resolve(item);
      const charge = chargeFor(item, address.country);
      const promo = await this.resolvePromotionCode(promotionCode, charge.amountMinor, charge.currency);
      let taxFallback = false;
      const createPreview = (automaticTax: boolean) =>
        this.gateway.stripe.invoices.createPreview({
          customer: customerId,
          // Learning bills ₹499 to an Indian billing address, $4.99 elsewhere,
          // from the same Price's currency_options.
          currency: charge.currency,
          automatic_tax: { enabled: automaticTax },
          ...(promo ? { discounts: [{ promotion_code: promo.promoId }] } : {}),
          subscription_details: { items: [{ price: price.id, quantity: 1 }] },
        });
      let preview: Stripe.Invoice;
      try {
        preview = await createPreview(true);
      } catch (err) {
        if (this.gateway.mode === 'test' && isTaxNotConfiguredError(err)) {
          taxFallback = true;
          this.logger.warn('Stripe Tax not configured in Test Mode; quoting subscription with automatic_tax disabled.');
          preview = await createPreview(false);
        } else {
          throw err;
        }
      }
      const taxMinor = (preview.total_taxes ?? []).reduce((s, t) => s + t.amount, 0);
      const discountMinor = (preview.total_discount_amounts ?? []).reduce((s, d) => s + d.amount, 0);
      const taxLines = await this.taxLinesFromInvoice(preview);
      return {
        itemId: item.id,
        label: item.label,
        kind: item.kind,
        currency: preview.currency,
        subtotalMinor: preview.subtotal,
        discountMinor,
        taxMinor,
        totalMinor: preview.total,
        taxLines,
        taxNote: taxFallback
          ? 'Test mode: Stripe Tax head office address is not configured yet ($0.00 tax estimate).'
          : this.taxNote(taxMinor, taxLines),
        taxCalculationId: null,
        billingAddressSummary: summary,
        promotionCode: promo?.code ?? null,
      };
    } catch (err) {
      throw toClientError(err, `quote ${itemId}`);
    }
  }

  // ---------------------------------------------------------------- create

  async create(userId: string, input: CreateCheckoutInput) {
    const item = this.item(input.itemId);
    const key = `${userId}:${input.idempotencyKey}`;

    // Double-submit: the same attempt key returns the same order and the same
    // client secret, never a second charge.
    const prior = await this.prisma.billingOrder.findUnique({ where: { idempotencyKey: key } });
    if (prior) {
      if (prior.userId !== userId || prior.itemId !== item.id) throw new ConflictException('That checkout key was already used.');
      return this.resume(prior);
    }

    const address = await this.billingAddress(userId);
    const charge = chargeFor(item, address.country);
    if (item.oncePerUser && (await this.hasClaimed(userId, item))) {
      throw new BadRequestException('You have already used your one-time trial.');
    }
    if (item.kind === 'recurring') await this.assertNotAlreadySubscribed(userId, item);

    const customerId = await this.customers.ensureCustomer(userId);
    if (input.paymentMethodId) await this.paymentMethods.ownedPaymentMethod(userId, input.paymentMethodId);
    const promo = input.promotionCode ? await this.resolvePromotionCode(input.promotionCode, charge.amountMinor, charge.currency) : null;

    const order = await this.prisma.billingOrder.create({
      data: {
        userId,
        itemId: item.id,
        kind: item.kind === 'recurring' ? 'subscription' : 'one_time',
        currency: charge.currency,
        subtotalMinor: charge.amountMinor,
        totalMinor: charge.amountMinor,
        idempotencyKey: key,
        savePaymentMethod: item.kind === 'one_time' ? Boolean(input.savePaymentMethod) : true,
      },
    });
    await billingAudit(this.prisma, 'checkout.created', userId, { orderId: order.id, itemId: item.id, promotionCode: promo?.code ?? null });

    try {
      return item.kind === 'recurring'
        ? await this.createSubscription(order, item, customerId, input.paymentMethodId, charge.currency, promo?.promoId)
        : await this.createOneTime(order, item, customerId, input, promo);
    } catch (err) {
      await this.prisma.billingOrder.update({
        where: { id: order.id },
        data: { status: 'failed', failureReason: describeStripeError(err).slice(0, 300) },
      });
      throw toClientError(err, `checkout ${item.id}`);
    }
  }

  private async createOneTime(
    order: BillingOrder,
    item: BillingItem,
    customerId: string,
    input: CreateCheckoutInput,
    promo: { promoId: string; code: string; discountMinor: number } | null = null,
  ) {
    const stripe = this.gateway.stripe;
    const taxableAmount = promo ? Math.max(50, item.amountMinor - promo.discountMinor) : item.amountMinor;
    let calc: Stripe.Tax.Calculation | null = null;
    try {
      calc = await this.calculateOneTimeTax(customerId, item, taxableAmount);
    } catch (err) {
      if (this.gateway.mode === 'test' && isTaxNotConfiguredError(err)) {
        this.logger.warn('Stripe Tax not configured in Test Mode; creating one-time PaymentIntent without Stripe Tax.');
        calc = null;
      } else {
        throw err;
      }
    }
    const totalMinor = calc ? calc.amount_total : taxableAmount;
    const taxMinor = calc ? calc.tax_amount_exclusive : 0;
    const pi = await stripe.paymentIntents.create(
      {
        amount: totalMinor,
        currency: item.currency,
        customer: customerId,
        // Cards only, regardless of what the Dashboard enables.
        allowed_payment_method_types: ['card'],
        description: item.label,
        metadata: {
          orderId: order.id,
          userId: order.userId,
          itemId: item.id,
          taxCalculationId: calc?.id ?? '',
          ...(promo ? { promotionCode: promo.code } : {}),
        },
        // Explicit consent only. Unticked → the card is used once and is not
        // attached to the customer or reusable.
        ...(input.savePaymentMethod ? { setup_future_usage: 'off_session' as const } : {}),
        ...(input.paymentMethodId ? { payment_method: input.paymentMethodId } : {}),
      },
      { idempotencyKey: `tradew-pi-${order.id}` },
    );
    const taxLines = calc ? await this.taxLinesFromCalculation(calc) : [];
    const updated = await this.prisma.billingOrder.update({
      where: { id: order.id },
      data: {
        stripePaymentIntentId: pi.id,
        paymentStatus: pi.status,
        taxMinor,
        totalMinor,
        taxCalculationId: calc?.id ?? null,
        taxBreakdown: taxLines as unknown as Prisma.InputJsonValue,
      },
    });
    return this.checkoutResponse(updated, pi.client_secret, taxLines);
  }

  private async createSubscription(
    order: BillingOrder,
    item: BillingItem,
    customerId: string,
    paymentMethodId: string | undefined,
    currency: string,
    promotionCodeId?: string,
  ) {
    const stripe = this.gateway.stripe;
    const price = await this.prices.resolve(item);
    const createStripeSub = (automaticTax: boolean) =>
      stripe.subscriptions.create(
        {
          customer: customerId,
          items: [{ price: price.id, quantity: 1 }],
          currency,
          payment_behavior: 'default_incomplete',
          payment_settings: { save_default_payment_method: 'on_subscription', payment_method_types: ['card'] },
          automatic_tax: { enabled: automaticTax },
          ...(promotionCodeId ? { discounts: [{ promotion_code: promotionCodeId }] } : {}),
          ...(paymentMethodId ? { default_payment_method: paymentMethodId } : {}),
          metadata: { orderId: order.id, userId: order.userId, itemId: item.id },
          expand: ['latest_invoice.confirmation_secret', 'latest_invoice.payments'],
        },
        { idempotencyKey: automaticTax ? `tradew-sub-${order.id}` : `tradew-sub-${order.id}-notax` },
      );

    let sub: Stripe.Subscription;
    try {
      sub = await createStripeSub(true);
    } catch (err) {
      if (this.gateway.mode === 'test' && isTaxNotConfiguredError(err)) {
        this.logger.warn('Stripe Tax not configured in Test Mode; creating subscription with automatic_tax disabled.');
        sub = await createStripeSub(false);
      } else {
        throw err;
      }
    }
    const invoice = sub.latest_invoice as Stripe.Invoice | null;
    if (!invoice) throw new Error(`subscription ${sub.id} has no first invoice`);
    const taxMinor = (invoice.total_taxes ?? []).reduce((s, t) => s + t.amount, 0);
    const taxLines = await this.taxLinesFromInvoice(invoice);
    const piId = firstInvoicePaymentIntentId(invoice);
    const updated = await this.prisma.billingOrder.update({
      where: { id: order.id },
      data: {
        stripeSubscriptionId: sub.id,
        stripeInvoiceId: invoice.id ?? null,
        stripePriceId: price.id,
        stripePaymentIntentId: piId,
        hostedInvoiceUrl: invoice.hosted_invoice_url ?? null,
        invoicePdf: invoice.invoice_pdf ?? null,
        paymentStatus: invoice.status ?? null,
        currency: invoice.currency,
        subtotalMinor: invoice.subtotal,
        taxMinor,
        totalMinor: invoice.total,
        taxBreakdown: taxLines as unknown as Prisma.InputJsonValue,
      },
    });
    return this.checkoutResponse(updated, invoice.confirmation_secret?.client_secret ?? null, taxLines);
  }

  /** Re-open an existing attempt (double-submit or page reload). */
  private async resume(order: BillingOrder) {
    const stripe = this.gateway.stripe;
    let clientSecret: string | null = null;
    try {
      if (order.kind === 'one_time' && order.stripePaymentIntentId) {
        clientSecret = (await stripe.paymentIntents.retrieve(order.stripePaymentIntentId)).client_secret;
      } else if (order.stripeInvoiceId) {
        const inv = await stripe.invoices.retrieve(order.stripeInvoiceId, { expand: ['confirmation_secret'] });
        clientSecret = inv.confirmation_secret?.client_secret ?? null;
      }
    } catch (err) {
      throw toClientError(err, 'resume checkout');
    }
    return this.checkoutResponse(order, clientSecret, (order.taxBreakdown as unknown as TaxLine[]) ?? []);
  }

  private checkoutResponse(order: BillingOrder, clientSecret: string | null, taxLines: TaxLine[]) {
    return {
      orderId: order.id,
      status: order.status,
      kind: order.kind,
      clientSecret,
      publishableKey: this.gateway.publishableKey,
      currency: order.currency,
      subtotalMinor: order.subtotalMinor,
      taxMinor: order.taxMinor,
      totalMinor: order.totalMinor,
      taxLines,
      taxNote: this.taxNote(order.taxMinor, taxLines),
    };
  }

  private async assertNotAlreadySubscribed(userId: string, item: BillingItem) {
    // Only block when the user holds a recurring Stripe subscription (`sub_*`)
    // for this planCode. Fixed-term one-time passes (`pi_*`, e.g. 7-day trial)
    // are allowed to upgrade directly into a recurring subscription.
    const live = await this.prisma.subscription.findFirst({
      where: {
        userId,
        billingProvider: 'stripe',
        billingReference: { startsWith: 'sub_' },
        plan: { code: item.planCode },
        status: { in: ['ACTIVE', 'TRIALING', 'PAST_DUE'] },
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
    });
    if (live) {
      throw new ConflictException(
        live.cancelAtPeriodEnd
          ? 'Your subscription is set to end. Resume it from Billing instead of buying again.'
          : 'You already have an active subscription to this plan. Switch terms from Billing instead.',
      );
    }
  }

  // ---------------------------------------------------------------- read

  private orderView(o: BillingOrder) {
    const item = billingItem(o.itemId);
    return {
      id: o.id,
      itemId: o.itemId,
      label: item?.label ?? o.itemId,
      kind: o.kind,
      status: o.status,
      paymentStatus: o.paymentStatus,
      currency: o.currency,
      subtotalMinor: o.subtotalMinor,
      taxMinor: o.taxMinor,
      totalMinor: o.totalMinor,
      refundedMinor: o.refundedMinor,
      taxLines: (o.taxBreakdown as unknown as TaxLine[]) ?? [],
      savePaymentMethod: o.savePaymentMethod,
      failureReason: o.failureReason,
      hostedInvoiceUrl: o.hostedInvoiceUrl ?? null,
      invoicePdf: o.invoicePdf ?? null,
      paidAt: o.paidAt?.toISOString() ?? null,
      createdAt: o.createdAt.toISOString(),
      accessPath: item?.accessPath ?? '/dashboard',
    };
  }

  async getOrder(userId: string, orderId: string) {
    const order = await this.prisma.billingOrder.findUnique({ where: { id: orderId } });
    if (!order || order.userId !== userId) throw new NotFoundException('Order not found.');
    return this.orderView(order);
  }

  /**
   * After Stripe.js finishes confirming, the page calls this to learn where
   * the payment stands. It refreshes the RAW Stripe status for display
   * (`processing`, `requires_action`, ...) but never marks an order paid:
   * that only happens when the signed webhook arrives.
   */
  async confirm(userId: string, orderId: string) {
    const order = await this.prisma.billingOrder.findUnique({ where: { id: orderId } });
    if (!order || order.userId !== userId) throw new NotFoundException('Order not found.');
    if (order.status === 'pending' || order.status === 'processing') {
      try {
        if (order.stripePaymentIntentId) {
          const pi = await this.gateway.stripe.paymentIntents.retrieve(order.stripePaymentIntentId);
          const status = pi.status === 'processing' || pi.status === 'succeeded' ? 'processing' : order.status;
          await this.prisma.billingOrder.update({ where: { id: order.id }, data: { paymentStatus: pi.status, status } });
        } else if (order.stripeInvoiceId) {
          const inv = await this.gateway.stripe.invoices.retrieve(order.stripeInvoiceId, { expand: ['payments'] });
          const piId = firstInvoicePaymentIntentId(inv);
          await this.prisma.billingOrder.update({
            where: { id: order.id },
            data: { paymentStatus: inv.status ?? order.paymentStatus, ...(piId ? { stripePaymentIntentId: piId } : {}) },
          });
        }
      } catch (err) {
        this.logger.warn(`confirm refresh for ${order.id} failed: ${describeStripeError(err)}`);
      }
    }
    return this.getOrder(userId, orderId);
  }

  async listOrders(userId: string) {
    const orders = await this.prisma.billingOrder.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 50 });
    return { orders: orders.map((o) => this.orderView(o)) };
  }

  async listSubscriptions(userId: string) {
    const subs = await this.prisma.subscription.findMany({
      where: { userId },
      include: { plan: { select: { code: true, name: true } } },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    const now = new Date();
    return {
      subscriptions: subs.map((s) => {
        const isOneTimeExpired = Boolean(s.billingReference?.startsWith('pi_') && s.expiresAt && s.expiresAt <= now);
        const status = isOneTimeExpired && (s.status === 'ACTIVE' || s.status === 'TRIALING') ? 'EXPIRED' : s.status;
        return {
          id: s.id,
          plan: s.plan.name,
          planCode: s.plan.code,
          status,
          provider: s.billingProvider,
          stripePriceId: s.stripePriceId ?? null,
          renews: s.billingProvider === 'stripe' && s.billingReference?.startsWith('sub_') ? !s.cancelAtPeriodEnd && status !== 'CANCELED' && status !== 'EXPIRED' : false,
          cancelAtPeriodEnd: s.cancelAtPeriodEnd,
          expiresAt: s.expiresAt?.toISOString() ?? null,
          startedAt: s.startedAt.toISOString(),
        };
      }),
    };
  }

  /** Cancel at period end (access continues until it), or resume. */
  async setCancelAtPeriodEnd(userId: string, subscriptionId: string, cancel: boolean) {
    const sub = await this.prisma.subscription.findUnique({
      where: { id: subscriptionId },
      include: { plan: { select: { name: true } } },
    });
    if (!sub || sub.userId !== userId) throw new NotFoundException('Subscription not found.');
    if (sub.billingProvider !== 'stripe' || !sub.billingReference?.startsWith('sub_')) {
      throw new BadRequestException('This plan does not renew automatically, so there is nothing to cancel.');
    }
    try {
      await this.gateway.stripe.subscriptions.update(sub.billingReference, { cancel_at_period_end: cancel });
    } catch (err) {
      throw toClientError(err, 'update subscription');
    }
    await this.prisma.subscription.update({
      where: { id: sub.id },
      data: { cancelAtPeriodEnd: cancel, canceledAt: cancel ? new Date() : null },
    });
    await billingAudit(this.prisma, cancel ? 'subscription.cancel_scheduled' : 'subscription.resumed', userId, { subscriptionId: sub.billingReference });

    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { email: true, firstName: true } });
    const accessUntil = sub.expiresAt ? sub.expiresAt.toLocaleDateString('en-US', { timeZone: 'UTC', dateStyle: 'medium' }) : 'the end of the current period';
    this.email?.dispatch(
      cancel ? 'subscription_canceled' : 'subscription_resumed',
      user?.email,
      { FirstName: user?.firstName || 'there', ItemName: sub.plan.name, AccessUntil: accessUntil },
      { userId },
    );
    await this.notifications
      ?.create(userId, {
        category: 'billing',
        title: cancel ? 'Subscription renewal canceled' : 'Subscription renewal resumed',
        body: cancel
          ? `${sub.plan.name} will not renew. Access continues until ${accessUntil}.`
          : `${sub.plan.name} will renew automatically on ${accessUntil}.`,
        metadata: { subscriptionId: sub.id, link: '/settings/billing' },
      })
      .catch(() => undefined);

    return this.listSubscriptions(userId);
  }

  /** Upgrade or downgrade an active recurring Stripe subscription between terms of the same plan. */
  async changePlan(userId: string, subscriptionId: string, newItemId: string) {
    const newItem = this.item(newItemId);
    if (newItem.kind !== 'recurring') {
      throw new BadRequestException('You can only switch to a recurring subscription term.');
    }
    const sub = await this.prisma.subscription.findUnique({
      where: { id: subscriptionId },
      include: { plan: { select: { code: true, name: true } } },
    });
    if (!sub || sub.userId !== userId) throw new NotFoundException('Subscription not found.');
    if (sub.billingProvider !== 'stripe' || !sub.billingReference?.startsWith('sub_')) {
      throw new BadRequestException('Only recurring Stripe subscriptions can switch terms.');
    }
    if (!['ACTIVE', 'TRIALING', 'PAST_DUE'].includes(sub.status)) {
      throw new BadRequestException('Only an active subscription can switch plans.');
    }
    if (sub.plan.code !== newItem.planCode) {
      throw new BadRequestException('Switch plans within the same product (e.g. Sentinel Pro terms).');
    }

    try {
      const newPrice = await this.prices.resolve(newItem);
      if (sub.stripePriceId === newPrice.id) {
        throw new BadRequestException('You are already on that plan term.');
      }
      const stripeSub = await this.gateway.stripe.subscriptions.retrieve(sub.billingReference);
      const currentItem = stripeSub.items.data[0];
      if (!currentItem) throw new BadRequestException('Subscription has no active line item.');

      const oldItemLabel = billingItem(stripeSub.metadata?.itemId ?? '')?.label ?? sub.plan.name;
      const updated = await this.gateway.stripe.subscriptions.update(sub.billingReference, {
        items: [{ id: currentItem.id, price: newPrice.id }],
        proration_behavior: 'create_prorations',
        cancel_at_period_end: false,
        metadata: { ...stripeSub.metadata, itemId: newItem.id },
      });

      const periodEnds = updated.items.data.map((i) => i.current_period_end).filter((n) => typeof n === 'number' && n > 0);
      const expiresAt = periodEnds.length ? new Date(Math.max(...periodEnds) * 1000) : sub.expiresAt;

      await this.prisma.subscription.update({
        where: { id: sub.id },
        data: { stripePriceId: newPrice.id, cancelAtPeriodEnd: false, canceledAt: null, expiresAt },
      });
      await billingAudit(this.prisma, 'subscription.plan_changed', userId, {
        subscriptionId: sub.billingReference,
        newItemId: newItem.id,
        newPriceId: newPrice.id,
      });

      const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { email: true, firstName: true } });
      const accessUntil = expiresAt ? expiresAt.toLocaleDateString('en-US', { timeZone: 'UTC', dateStyle: 'medium' }) : 'end of period';
      this.email?.dispatch(
        'plan_changed',
        user?.email,
        { FirstName: user?.firstName || 'there', OldItemName: oldItemLabel, NewItemName: newItem.label, AccessUntil: accessUntil },
        { userId },
      );
      await this.notifications
        ?.create(userId, {
          category: 'billing',
          title: 'Subscription plan updated',
          body: `Switched to ${newItem.label}.`,
          metadata: { subscriptionId: sub.id, itemId: newItem.id, link: '/settings/billing' },
        })
        .catch(() => undefined);
    } catch (err) {
      throw toClientError(err, 'change subscription plan');
    }

    return this.listSubscriptions(userId);
  }

  // ---------------------------------------------------------------- tax recalc

  /**
   * The billing address changed: tax on any one-time order that has not been
   * paid yet was computed for the old address. Recalculate and update the
   * PaymentIntent amount so it always equals the new total. (Subscription
   * invoices are taxed by Stripe from the customer address at finalisation.)
   */
  async recalculatePendingOrders(userId: string): Promise<void> {
    if (!this.gateway.enabled) return;
    const open = await this.prisma.billingOrder.findMany({
      where: { userId, kind: 'one_time', status: 'pending', stripePaymentIntentId: { not: null } },
    });
    if (!open.length) return;
    const customerId = await this.customers.ensureCustomer(userId);
    for (const order of open) {
      const item = billingItem(order.itemId);
      if (!item) continue;
      try {
        const pi = await this.gateway.stripe.paymentIntents.retrieve(order.stripePaymentIntentId!);
        if (!['requires_payment_method', 'requires_confirmation'].includes(pi.status)) continue;
        const calc = await this.calculateOneTimeTax(customerId, item);
        await this.gateway.stripe.paymentIntents.update(pi.id, {
          amount: calc.amount_total,
          metadata: { ...pi.metadata, taxCalculationId: calc.id ?? '' },
        });
        const taxLines = await this.taxLinesFromCalculation(calc);
        await this.prisma.billingOrder.update({
          where: { id: order.id },
          data: {
            taxMinor: calc.tax_amount_exclusive,
            totalMinor: calc.amount_total,
            taxCalculationId: calc.id ?? null,
            taxBreakdown: taxLines as unknown as Prisma.InputJsonValue,
          },
        });
        await billingAudit(this.prisma, 'tax.recalculated', userId, { orderId: order.id, totalMinor: calc.amount_total });
      } catch (err) {
        this.logger.warn(`tax recalculation for ${order.id} failed: ${describeStripeError(err)}`);
      }
    }
  }

  // ---------------------------------------------------------------- trial claim

  async hasClaimed(userId: string, item: BillingItem): Promise<boolean> {
    if (!item.claimMetric) return false;
    const row = await this.prisma.usageCounter.findUnique({
      where: { userId_metric_periodKey: { userId, metric: item.claimMetric, periodKey: TRIAL_PERIOD_KEY } },
    });
    return row != null;
  }
}

/** The PaymentIntent behind an invoice's first payment, if Stripe has one. */
export function firstInvoicePaymentIntentId(invoice: Stripe.Invoice): string | null {
  const payments = invoice.payments?.data ?? [];
  for (const p of payments) {
    const pi = p.payment?.payment_intent;
    if (pi) return typeof pi === 'string' ? pi : pi.id;
  }
  return null;
}

export { BILLING_CURRENCY };
