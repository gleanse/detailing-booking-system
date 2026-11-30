const { lookupEwalletRequests } = require('./ewallet/xendit');
const { startPaymentAttempt, markPaymentFailed } = require('./queries');
const { confirmPaidBooking } = require('./invoice/confirm');
const { cancelHeldBooking } = require('./invoice/cancel');

const PAID_STATUS = 'SUCCEEDED';
const DEAD_STATUSES = ['CANCELED', 'EXPIRED', 'FAILED'];
const METHOD_LABELS = { invoice: 'invoice', gcash: 'GCash', maya: 'Maya' };

// decides what to do with the payment a booking already has open
const resolveOpenPayment = async (bookingId, payment, method) => {
  // no checkout link yet means another request is still creating it
  if (!payment.checkout_url) return { action: 'starting' };

  // pressing invoice again gives back the same link, nothing is cancelled
  if (payment.payment_method === 'invoice' && method === 'invoice') {
    return { action: 'reuse' };
  }

  if (payment.payment_method === 'invoice') {
    const settled = await cancelHeldBooking(bookingId);
    if (settled.outcome === 'confirmed') return { action: 'paid' };
    if (settled.outcome === 'refused') return { action: 'busy' };
    await markPaymentFailed(payment.id);
    return { action: 'proceed' };
  }

  const requests = await lookupEwalletRequests(payment.id);

  const paid = requests.find((request) => request.status === PAID_STATUS);
  if (paid) {
    await confirmPaidBooking({
      bookingId,
      paymentId: payment.id,
      xenditPaymentRequestId: paid.id,
    });
    return { action: 'paid' };
  }

  const dead =
    requests.length > 0 &&
    requests.every((request) => DEAD_STATUSES.includes(request.status));
  if (dead) {
    await markPaymentFailed(payment.id);
    return { action: 'proceed' };
  }

  // anything not clearly dead may still take a payment
  return { action: payment.payment_method === method ? 'reuse' : 'continue' };
};

// outcome: created | paid | reuse | continue | starting | busy | ended | unresolved
const runCheckout = async ({ bookingId, method, amount, amountPaid }) => {
  // a settled earlier payment is marked failed, so one more pass starts the new one
  for (let pass = 0; pass < 2; pass++) {
    const started = await startPaymentAttempt({
      bookingId,
      amount,
      amountPaid,
      method,
    });

    if (started.state === 'ended') return { outcome: 'ended' };
    if (started.state === 'created') {
      return { outcome: 'created', payment: started.payment };
    }

    const open = started.payment;
    const result = await resolveOpenPayment(bookingId, open, method);

    if (result.action === 'proceed') continue;
    return { outcome: result.action, payment: open };
  }

  return { outcome: 'unresolved' };
};

const blockedResponse = ({ outcome, payment }) => {
  if (outcome === 'ended') {
    return {
      status: 409,
      body: {
        success: false,
        reason: 'ended',
        message: 'Your payment window has ended. Please start a new booking.',
      },
    };
  }

  if (outcome === 'continue') {
    const label = METHOD_LABELS[payment.payment_method];
    return {
      status: 409,
      body: {
        success: false,
        message: `You have a ${label} payment in progress. Continue it, or wait for it to expire before choosing another method.`,
        reason: 'continue',
        continueUrl: payment.checkout_url,
        paymentId: payment.id,
      },
    };
  }

  const messages = {
    starting: 'Your payment is starting. Please try again in a moment.',
    busy: 'We could not close your earlier payment yet. Please try again in a moment.',
  };

  return {
    status: 409,
    body: {
      success: false,
      reason: outcome,
      message:
        messages[outcome] ||
        'Your payment could not be started. Please try again.',
    },
  };
};

module.exports = { runCheckout, blockedResponse };
