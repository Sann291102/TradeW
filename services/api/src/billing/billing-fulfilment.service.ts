import { Injectable, Logger } from '@nestjs/common';
import { Prisma, type BillingOrder } from '@prisma/client';
import Stripe = require('stripe');
import { PrismaService } from '../prisma/prisma.service';
import { EntitlementsService } from '../entitlements/entitlements.service';
import { EmailService } from '../mail/email.service';
import { NotificationService } from '../notification/notification.service';
import { StripeGateway } from './stripe.gateway';
import { StripeCustomerService } from './stripe-customer.service';
import { billingItem, formatMinor, TRIAL_PERIOD_KEY, type BillingItem } from './billing.catalog';
import { firstInvoicePaymentIntentId } from './checkout.service';
import { cardLabel } from './payment-methods.service';
import { billingAudit } from './billing-audit';
import { describeStripeError } from './stripe-errors';

function dateLabel(d: Date): string {
  return d.toLocaleDateString('en-US', { timeZone: 'UTC', dateStyle: 'medium' });
}
function dateTimeLabel(d: Date): string {
  return d.toLocaleString('en-US', { timeZone: 'UTC', dateStyle: 'medium', timeStyle: 'short' }) + ' UTC';
}
function addDays(from: Date, days: number): Date {
  return new Date(from.getTime() + days * 86400_000);
}
function idOf(x: string | { id: string } | null | undefined): string | null {
  if (!x) return null;
  return typeof x === 'string' ? x : x.id;
}

/**
 * Turns VERIFIED Stripe events into TradeW state: orders marked paid or
 * failed, entitlements activated, renewed, past-due or ended, receipts sent.
 *
 * Everything here is reached only from the signature-verified webhook (or an
 * operator retry). The browser saying "it worked" never grants anything.
 *
 * Atomicity & idempotency:
 *   · Outbound Stripe fetches happen BEFORE opening the DB transaction.
 *   · Order payment transition, `BillingTransaction` ledger row, one-time
 *     claim, and `Subscription` entitlement grant/renewal commit in ONE
 *     `prisma.$transaction`, so a transient failure never leaves an order marked
 *     `paid` with no entitlement (which previously caused webhook retries to
 *     short-circuit as already-paid).
 */
@Injectable()
export class BillingFulfilmentService {
  private readonly logger = new Logger(BillingFulfilmentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: StripeGateway,
    private readonly entitlements: EntitlementsService,
    private readonly email: EmailService,
    private readonly notifications: NotificationService,
    private readonly customers: StripeCustomerService,
  ) {}

  private async userContact(userId: string) {
    return this.prisma.user.findUnique({ where: { id: userId }, select: { email: true, firstName: true } });
  }

  private async cardLabelForPaymentIntent(piId: string | null): Promise<string> {
    if (!piId || !this.gateway.enabled) return 'Card';
    try {
      const pi = await this.gateway.stripe.paymentIntents.retrieve(piId, { expand: ['payment_method'] });
      const pm = pi.payment_method as Stripe.PaymentMethod | null;
      return pm?.card ? cardLabel(pm.card.brand, pm.card.last4) : 'Card';
    } catch {
      return 'Card';
    }
  }

  /** Atomically move an order to paid inside `tx`. Returns false when it already was. */
  private async markPaid(
    tx: Prisma.TransactionClient | PrismaService,
    orderId: string,
    data: Partial<BillingOrder>,
  ): Promise<boolean> {
    const res = await tx.billingOrder.updateMany({
      where: { id: orderId, status: { notIn: ['paid', 'refunded', 'partially_refunded'] } },
      data: { ...data, status: 'paid', paidAt: new Date() } as never,
    });
    return res.count === 1;
  }

  private async recordCharge(
    tx: Prisma.TransactionClient | PrismaService,
    orderId: string,
    objectId: string,
    amountMinor: number,
    currency: string,
  ) {
    // skipDuplicates avoids aborting the enclosing Postgres transaction on replay.
    await tx.billingTransaction.createMany({
      data: [{ orderId, type: 'charge', stripeObjectId: objectId, amountMinor, currency, status: 'succeeded' }],
      skipDuplicates: true,
    });
  }

  private async sendPaidEmails(order: BillingOrder, item: BillingItem, accessUntil: Date, piId: string | null, renewal: boolean) {
    const user = await this.userContact(order.userId);
    if (!user) return;
    const base = (process.env.FRONTEND_URL || 'http://localhost:3000').replace(/\/$/, '');
    const vars = {
      FirstName: user.firstName || 'there',
      OrderId: order.id,
      ItemName: item.label,
      Subtotal: formatMinor(order.subtotalMinor, order.currency),
      Tax: formatMinor(order.taxMinor, order.currency),
      Total: formatMinor(order.totalMinor, order.currency),
      PaidAt: dateTimeLabel(new Date()),
      CardLabel: await this.cardLabelForPaymentIntent(piId),
      AccessUntil: dateLabel(accessUntil),
      AccessUrl: `${base}${item.accessPath}`,
    };
    if (renewal) this.email.dispatch('payment_successful', user.email, vars, { userId: order.userId });
    else this.email.dispatch('order_confirmation', user.email, vars, { userId: order.userId });
    this.email.dispatch('order_receipt', user.email, vars, { userId: order.userId });
    await this.notifications
      .create(order.userId, {
        category: 'billing',
        title: renewal ? 'Subscription renewed' : 'Payment successful',
        body: `${item.label} is active until ${dateLabel(accessUntil)}.`,
        dedupeKey: `billing:order_paid:${order.id}`,
        metadata: { orderId: order.id, itemId: item.id, link: `/checkout/orders/${order.id}` },
      })
      .catch(() => undefined);
  }

  private async sendFailedEmail(order: BillingOrder, item: BillingItem, reason: string) {
    const user = await this.userContact(order.userId);
    this.email.dispatch(
      'payment_failed',
      user?.email,
      { FirstName: user?.firstName || 'there', ItemName: item.label, Total: formatMinor(order.totalMinor, order.currency), Reason: reason },
      { userId: order.userId },
    );
    await this.notifications
      .create(order.userId, {
        category: 'billing',
        title: 'Payment not completed',
        body: `Your payment for ${item.label} didn't go through.`,
        dedupeKey: `billing:order_failed:${order.id}`,
        metadata: { orderId: order.id, itemId: item.id, link: '/settings/billing' },
      })
      .catch(() => undefined);
  }

  // ================================================================ one-time

  private async orderForPaymentIntent(pi: Stripe.PaymentIntent): Promise<BillingOrder | null> {
    const byPi = await this.prisma.billingOrder.findUnique({ where: { stripePaymentIntentId: pi.id } });
    if (byPi) return byPi;
    const orderId = pi.metadata?.orderId;
    return orderId ? this.prisma.billingOrder.findUnique({ where: { id: orderId } }) : null;
  }

  async onPaymentIntentCreated(pi: Stripe.PaymentIntent) {
    const order = await this.orderForPaymentIntent(pi);
    if (order && order.status === 'pending') {
      await this.prisma.billingOrder.update({ where: { id: order.id }, data: { paymentStatus: pi.status } });
    }
  }

  async onPaymentIntentSucceeded(pi: Stripe.PaymentIntent) {
    const order = await this.orderForPaymentIntent(pi);
    // Subscription invoices are fulfilled from `invoice.paid`, which carries
    // the billing period. Only one-time orders are fulfilled here.
    if (!order || order.kind !== 'one_time') return;
    const item = billingItem(order.itemId);
    if (!item) return;

    // Stripe's amount is authoritative for what was charged; refuse to grant
    // if it disagrees with the server-computed total.
    if (pi.amount_received !== order.totalMinor || pi.currency !== order.currency) {
      this.logger.error(`AMOUNT MISMATCH on ${order.id}: charged ${pi.amount_received} ${pi.currency}, expected ${order.totalMinor} ${order.currency}`);
      await this.prisma.billingOrder.update({ where: { id: order.id }, data: { failureReason: 'Amount mismatch; held for review' } });
      await billingAudit(this.prisma, 'order.amount_mismatch', order.userId, { orderId: order.id, piId: pi.id });
      return;
    }

    const expiresAt = addDays(new Date(), item.days ?? 0);
    const txOutcome = await this.prisma.$transaction(async (tx) => {
      if (!(await this.markPaid(tx, order.id, { paymentStatus: pi.status, stripePaymentIntentId: pi.id }))) {
        return { kind: 'already_paid' as const };
      }
      await this.recordCharge(tx, order.id, idOf(pi.latest_charge) ?? pi.id, pi.amount_received, pi.currency);

      if (item.oncePerUser && item.claimMetric) {
        const claim = await tx.usageCounter.createMany({
          data: [{ userId: order.userId, metric: item.claimMetric, periodKey: TRIAL_PERIOD_KEY, used: 1 }],
          skipDuplicates: true,
        });
        if (claim.count === 0) {
          return { kind: 'duplicate_claim' as const };
        }
      }

      const sub = await this.entitlements.activate(order.userId, item.planCode, { trial: true, expiresAt }, tx);
      await tx.subscription.update({
        where: { id: sub.id },
        data: { billingProvider: 'stripe', billingReference: pi.id, trialEndsAt: expiresAt },
      });
      await tx.billingOrder.update({ where: { id: order.id }, data: { subscriptionId: sub.id } });
      return { kind: 'fulfilled' as const };
    });

    if (txOutcome.kind === 'already_paid') return;

    if (txOutcome.kind === 'duplicate_claim') {
      this.logger.error(`DUPLICATE one-time claim: order ${order.id} paid but NOT granted; initiating automatic refund`);
      await billingAudit(this.prisma, 'order.duplicate_claim', order.userId, { orderId: order.id });
      if (this.gateway.enabled) {
        await this.gateway.stripe.refunds
          .create({ payment_intent: pi.id, reason: 'duplicate' }, { idempotencyKey: `tradew-dup-refund-${order.id}` })
          .catch((e) => this.logger.error(`auto-refund failed for duplicate order ${order.id}: ${describeStripeError(e)}`));
      }
      return;
    }

    // Record the sale with Stripe Tax so it appears in tax reports.
    const calcId = order.taxCalculationId || pi.metadata?.taxCalculationId;
    if (calcId && this.gateway.enabled) {
      try {
        const tx = await this.gateway.stripe.tax.transactions.createFromCalculation(
          { calculation: calcId, reference: order.id, metadata: { orderId: order.id } },
          { idempotencyKey: `tradew-taxtx-${order.id}` },
        );
        await this.prisma.billingOrder.update({ where: { id: order.id }, data: { taxTransactionId: tx.id } });
      } catch (err) {
        this.logger.warn(`tax transaction for ${order.id} failed: ${describeStripeError(err)}`);
      }
    }

    // Saved with consent: let it be offered again in future checkouts.
    const pmId = idOf(pi.payment_method);
    if (order.savePaymentMethod && pmId && this.gateway.enabled) {
      await this.gateway.stripe.paymentMethods.update(pmId, { allow_redisplay: 'always' }).catch(() => undefined);
    }

    await billingAudit(this.prisma, 'order.paid', order.userId, { orderId: order.id, piId: pi.id, totalMinor: order.totalMinor });
    await this.sendPaidEmails(order, item, expiresAt, pi.id, false);
  }

  async onPaymentIntentFailed(pi: Stripe.PaymentIntent) {
    const order = await this.orderForPaymentIntent(pi);
    if (!order || order.kind !== 'one_time' || order.status === 'paid') return;
    const item = billingItem(order.itemId);
    const reason = pi.last_payment_error?.message || 'The payment was declined.';
    await this.prisma.billingOrder.update({
      where: { id: order.id },
      data: { status: 'failed', paymentStatus: pi.status, failureReason: reason.slice(0, 300) },
    });
    await billingAudit(this.prisma, 'order.failed', order.userId, { orderId: order.id, code: pi.last_payment_error?.code });
    if (item) await this.sendFailedEmail(order, item, reason);
  }

  async onPaymentIntentCanceled(pi: Stripe.PaymentIntent) {
    const order = await this.orderForPaymentIntent(pi);
    if (!order || order.status === 'paid') return;
    await this.prisma.billingOrder.update({ where: { id: order.id }, data: { status: 'canceled', paymentStatus: pi.status } });
    await billingAudit(this.prisma, 'order.canceled', order.userId, { orderId: order.id });
  }

  // ================================================================ subscriptions

  private subscriptionIdOf(invoice: Stripe.Invoice): string | null {
    return idOf(invoice.parent?.subscription_details?.subscription ?? null);
  }

  /**
   * Webhook payloads do not include `invoice.payments` (it is an expandable
   * list), so the PaymentIntent behind the invoice is read from a fresh,
   * expanded retrieve rather than from the event body.
   */
  private async expandedInvoice(invoice: Stripe.Invoice): Promise<Stripe.Invoice> {
    if (!invoice.id) return invoice;
    return this.gateway.stripe.invoices.retrieve(invoice.id, { expand: ['payments'] });
  }

  async onInvoicePaid(eventInvoice: Stripe.Invoice) {
    const subId = this.subscriptionIdOf(eventInvoice);
    if (!subId || !eventInvoice.id) return;
    const invoice = await this.expandedInvoice(eventInvoice);
    const stripeSub = await this.gateway.stripe.subscriptions.retrieve(subId);
    const userId =
      stripeSub.metadata?.userId || (await this.customers.userIdForCustomer(idOf(stripeSub.customer)));
    const item = billingItem(stripeSub.metadata?.itemId ?? '');
    if (!userId || !item) {
      this.logger.warn(`invoice.paid ${invoice.id}: subscription ${subId} is not a TradeW checkout; ignored`);
      return;
    }

    const periodEnds = stripeSub.items.data.map((i) => i.current_period_end).filter((n) => typeof n === 'number' && n > 0);
    const invEnds = (invoice.lines?.data ?? []).map((l) => l.period?.end).filter((n): n is number => typeof n === 'number' && n > 0);
    const maxPeriodEnd = Math.max(...(periodEnds.length ? periodEnds : invEnds));
    const periodEnd = Number.isFinite(maxPeriodEnd) && maxPeriodEnd > 0 ? new Date(maxPeriodEnd * 1000) : addDays(new Date(), 30);
    const piId = firstInvoicePaymentIntentId(invoice);
    const taxMinor = (invoice.total_taxes ?? []).reduce((s, t) => s + t.amount, 0);
    const isFirst = invoice.billing_reason === 'subscription_create';

    const fulfilledOrder = await this.prisma.$transaction(async (tx) => {
      let order =
        (await tx.billingOrder.findUnique({ where: { stripeInvoiceId: invoice.id! } })) ??
        (isFirst && stripeSub.metadata?.orderId
          ? await tx.billingOrder.findUnique({ where: { id: stripeSub.metadata.orderId } })
          : null);
      if (!order) {
        order = await tx.billingOrder.upsert({
          where: { idempotencyKey: `invoice:${invoice.id}` },
          create: {
            userId,
            itemId: item.id,
            kind: 'renewal',
            currency: invoice.currency,
            subtotalMinor: invoice.subtotal,
            taxMinor,
            totalMinor: invoice.total,
            idempotencyKey: `invoice:${invoice.id}`,
            stripeInvoiceId: invoice.id,
            stripeSubscriptionId: subId,
            stripePaymentIntentId: piId,
            hostedInvoiceUrl: invoice.hosted_invoice_url ?? null,
            invoicePdf: invoice.invoice_pdf ?? null,
            savePaymentMethod: true,
          },
          update: {},
        });
      }

      const paid = await this.markPaid(tx, order.id, {
        paymentStatus: invoice.status ?? 'paid',
        stripeInvoiceId: invoice.id,
        stripeSubscriptionId: subId,
        hostedInvoiceUrl: invoice.hosted_invoice_url ?? null,
        invoicePdf: invoice.invoice_pdf ?? null,
        ...(piId ? { stripePaymentIntentId: piId } : {}),
        subtotalMinor: invoice.subtotal,
        taxMinor,
        totalMinor: invoice.total,
      });
      if (!paid) return null;

      await this.recordCharge(tx, order.id, piId ?? invoice.id!, invoice.amount_paid, invoice.currency);

      // Entitlement: one Subscription row per Stripe subscription, extended on
      // each paid invoice to the end of the period it paid for.
      const existing = await tx.subscription.findFirst({ where: { billingProvider: 'stripe', billingReference: subId } });
      let entitlementId: string;
      if (existing) {
        await this.entitlements.renew(existing.id, periodEnd, tx);
        entitlementId = existing.id;
      } else {
        // Supersede any active one-time trial pass for the same planCode so
        // trial → paid subscribers do not hold duplicate rows.
        await tx.subscription.updateMany({
          where: {
            userId,
            billingProvider: 'stripe',
            billingReference: { startsWith: 'pi_' },
            plan: { code: item.planCode },
            status: { in: ['ACTIVE', 'TRIALING'] },
          },
          data: { status: 'CANCELED', canceledAt: new Date(), expiresAt: new Date() },
        });
        const created = await this.entitlements.activate(userId, item.planCode, { expiresAt: periodEnd }, tx);
        await tx.subscription.update({
          where: { id: created.id },
          data: {
            billingProvider: 'stripe',
            billingReference: subId,
            stripePriceId: stripeSub.items.data[0]?.price.id ?? null,
            cancelAtPeriodEnd: stripeSub.cancel_at_period_end,
          },
        });
        entitlementId = created.id;
      }
      return tx.billingOrder.update({ where: { id: order.id }, data: { subscriptionId: entitlementId } });
    });

    if (!fulfilledOrder) return;

    await billingAudit(this.prisma, isFirst ? 'subscription.started' : 'subscription.renewed', userId, {
      orderId: fulfilledOrder.id,
      invoiceId: invoice.id,
      subscriptionId: subId,
      totalMinor: invoice.total,
    });
    await this.sendPaidEmails(fulfilledOrder, item, periodEnd, piId, !isFirst);
  }

  async onInvoicePaymentFailed(eventInvoice: Stripe.Invoice) {
    const subId = this.subscriptionIdOf(eventInvoice);
    if (!subId || !eventInvoice.id) return;
    const invoice = await this.expandedInvoice(eventInvoice);
    const stripeSub = await this.gateway.stripe.subscriptions.retrieve(subId);
    const item = billingItem(stripeSub.metadata?.itemId ?? '');
    const userId = stripeSub.metadata?.userId || (await this.customers.userIdForCustomer(idOf(stripeSub.customer)));
    if (!item || !userId) return;
    const order =
      (await this.prisma.billingOrder.findUnique({ where: { stripeInvoiceId: invoice.id } })) ??
      (await this.prisma.billingOrder.upsert({
        where: { idempotencyKey: `invoice:${invoice.id}` },
        create: {
          userId,
          itemId: item.id,
          kind: 'renewal',
          currency: invoice.currency,
          subtotalMinor: invoice.subtotal,
          totalMinor: invoice.total,
          idempotencyKey: `invoice:${invoice.id}`,
          stripeInvoiceId: invoice.id,
          stripeSubscriptionId: subId,
        },
        update: {},
      }));
    if (order.status === 'paid' || order.status === 'failed') return;
    await this.prisma.billingOrder.update({
      where: { id: order.id },
      data: { status: 'failed', paymentStatus: invoice.status ?? 'open', failureReason: 'The card was declined or needs authentication.' },
    });
    const ent = await this.prisma.subscription.findFirst({ where: { billingProvider: 'stripe', billingReference: subId } });
    if (ent) await this.entitlements.markPastDue(ent.id);
    await billingAudit(this.prisma, 'invoice.payment_failed', userId, { invoiceId: invoice.id, subscriptionId: subId });
    await this.sendFailedEmail(order, item, 'The card was declined or needs authentication.');
  }

  async onSubscriptionUpdated(sub: Stripe.Subscription) {
    const ent = await this.prisma.subscription.findFirst({
      where: { billingProvider: 'stripe', billingReference: sub.id },
      include: { plan: { select: { name: true } } },
    });
    if (!ent) return;

    const periodEnds = sub.items.data.map((i) => i.current_period_end).filter((n) => typeof n === 'number' && n > 0);
    const expiresAt = periodEnds.length ? new Date(Math.max(...periodEnds) * 1000) : ent.expiresAt;
    const becamePastDue = (sub.status === 'past_due' || sub.status === 'unpaid') && ent.status !== 'PAST_DUE';
    const endedInStripe = sub.status === 'canceled' || sub.status === 'incomplete_expired';

    await this.prisma.subscription.update({
      where: { id: ent.id },
      data: {
        cancelAtPeriodEnd: endedInStripe ? false : sub.cancel_at_period_end,
        canceledAt: endedInStripe || sub.cancel_at_period_end ? ent.canceledAt ?? new Date() : null,
        stripePriceId: sub.items.data[0]?.price.id ?? ent.stripePriceId,
        expiresAt,
        ...(endedInStripe ? { status: 'CANCELED' } : {}),
        ...(!endedInStripe && (sub.status === 'past_due' || sub.status === 'unpaid') ? { status: 'PAST_DUE' } : {}),
        ...(sub.status === 'active' && ent.status === 'PAST_DUE' ? { status: 'ACTIVE' } : {}),
      },
    });

    if (becamePastDue) {
      const user = await this.userContact(ent.userId);
      const itemLabel = billingItem(sub.metadata?.itemId ?? '')?.label ?? ent.plan.name;
      this.email.dispatch(
        'subscription_past_due',
        user?.email,
        { FirstName: user?.firstName || 'there', ItemName: itemLabel },
        { userId: ent.userId },
      );
      await this.notifications
        .create(ent.userId, {
          category: 'billing',
          title: 'Payment method needs attention',
          body: `Your renewal payment for ${itemLabel} failed. Update your card in Billing to avoid losing access.`,
          dedupeKey: `billing:sub_past_due:${ent.id}:${new Date().toISOString().slice(0, 10)}`,
          metadata: { subscriptionId: ent.id, link: '/settings/billing' },
        })
        .catch(() => undefined);
    }
  }

  async onSubscriptionDeleted(sub: Stripe.Subscription) {
    const ent = await this.prisma.subscription.findFirst({
      where: { billingProvider: 'stripe', billingReference: sub.id },
      include: { plan: { select: { name: true } } },
    });
    if (!ent) return;
    const endedAt = new Date();
    await this.prisma.subscription.update({
      where: { id: ent.id },
      data: { status: 'CANCELED', canceledAt: ent.canceledAt ?? endedAt, expiresAt: endedAt, cancelAtPeriodEnd: false },
    });
    await billingAudit(this.prisma, 'subscription.ended', ent.userId, { subscriptionId: sub.id });

    const user = await this.userContact(ent.userId);
    const itemLabel = billingItem(sub.metadata?.itemId ?? '')?.label ?? ent.plan.name;
    this.email.dispatch(
      'subscription_expired',
      user?.email,
      { FirstName: user?.firstName || 'there', ItemName: itemLabel, EndedAt: dateLabel(endedAt) },
      { userId: ent.userId },
    );
    await this.notifications
      .create(ent.userId, {
        category: 'billing',
        title: 'Subscription ended',
        body: `Your ${itemLabel} subscription has ended.`,
        dedupeKey: `billing:sub_ended:${ent.id}`,
        metadata: { subscriptionId: ent.id, link: '/settings/billing' },
      })
      .catch(() => undefined);
  }

  // ================================================================ refunds

  async onChargeRefunded(charge: Stripe.Charge) {
    const piId = idOf(charge.payment_intent);
    if (!piId) return;
    const order = await this.prisma.billingOrder.findUnique({ where: { stripePaymentIntentId: piId } });
    if (!order) return;
    const item = billingItem(order.itemId);
    const refunded = charge.amount_refunded;
    if (refunded <= order.refundedMinor) return; // already recorded
    const delta = refunded - order.refundedMinor;
    const full = refunded >= charge.amount;

    await this.prisma.billingTransaction.createMany({
      data: [{ orderId: order.id, type: 'refund', stripeObjectId: `${charge.id}:refunded:${refunded}`, amountMinor: delta, currency: charge.currency, status: 'succeeded' }],
      skipDuplicates: true,
    });
    await this.prisma.billingOrder.update({
      where: { id: order.id },
      data: { refundedMinor: refunded, status: full ? 'refunded' : 'partially_refunded' },
    });

    // A full refund takes back what that payment bought.
    let accessNote = 'Your access is unchanged.';
    if (full && order.subscriptionId) {
      const ent = await this.prisma.subscription.findUnique({ where: { id: order.subscriptionId } });
      if (ent) {
        await this.prisma.subscription.update({ where: { id: ent.id }, data: { status: 'CANCELED', canceledAt: new Date(), expiresAt: new Date(), cancelAtPeriodEnd: false } });
        if (ent.billingReference?.startsWith('sub_') && this.gateway.enabled) {
          await this.gateway.stripe.subscriptions.cancel(ent.billingReference).catch((e) =>
            this.logger.warn(`cancel after refund failed for ${ent.billingReference}: ${describeStripeError(e)}`),
          );
        }
        accessNote = 'Access bought with this payment has ended, and the subscription will not renew.';
      }
    }
    await billingAudit(this.prisma, full ? 'order.refunded' : 'order.partially_refunded', order.userId, { orderId: order.id, refundedMinor: refunded });
    const user = await this.userContact(order.userId);
    const refundLabel = formatMinor(delta, charge.currency);
    this.email.dispatch(
      'refund_confirmation',
      user?.email,
      {
        FirstName: user?.firstName || 'there',
        RefundAmount: refundLabel,
        ItemName: item?.label ?? order.itemId,
        OrderId: order.id,
        AccessNote: accessNote,
      },
      { userId: order.userId },
    );
    await this.notifications
      .create(order.userId, {
        category: 'billing',
        title: 'Refund issued',
        body: `${refundLabel} was refunded for ${item?.label ?? order.itemId}.`,
        dedupeKey: `billing:refund:${charge.id}:${refunded}`,
        metadata: { orderId: order.id, refundedMinor: refunded, link: `/checkout/orders/${order.id}` },
      })
      .catch(() => undefined);
  }
}
