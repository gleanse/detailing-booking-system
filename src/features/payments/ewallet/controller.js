const {
  EWALLET_CHANNELS,
  createEwalletRequest,
  lookupEwalletRequests,
} = require('./xendit');
const { saveEwalletRequest } = require('./queries');
const { startPaymentAttempt, markPaymentFailed } = require('../queries');
const {
  getLockedBookingForInvoice,
  extendHoldForPayment,
  getPaymentById,
} = require('../invoice/queries');
const { confirmPaidBooking } = require('../invoice/confirm');
const { cancelHeldBooking } = require('../invoice/cancel');
const {
  hasValidBookingToken,
  notAllowed,
} = require('../../bookings/booking-token');

const PAID_STATUS = 'SUCCEEDED';
const DEAD_STATUSES = ['CANCELED', 'EXPIRED', 'FAILED'];
const METHOD_LABELS = { gcash: 'GCash', maya: 'Maya' };

const windowEnded = {
  success: false,
  message: 'Your payment window has ended. Please start a new booking.',
};

// decides what to do with the payment a booking already has open
const resolveOpenPayment = async (bookingId, payment, method) => {
  // no checkout link yet means another request is still creating it
  if (!payment.checkout_url) return { action: 'starting' };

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

const startCheckout = async ({ bookingId, payment, amountPaid, method }) => {
  let created;
  try {
    created = await createEwalletRequest({
      paymentId: payment.id,
      amount: amountPaid,
      method,
    });
  } catch (error) {
    await markPaymentFailed(payment.id);
    throw error;
  }

  await saveEwalletRequest({
    paymentId: payment.id,
    requestId: created.requestId,
    checkoutUrl: created.checkoutUrl,
  });

  await extendHoldForPayment(bookingId);

  return {
    success: true,
    redirectUrl: created.checkoutUrl,
    paymentId: payment.id,
  };
};

const createEwalletPayment = async (req, res) => {
  try {
    const { bookingId, method } = req.body;

    if (!bookingId || !EWALLET_CHANNELS[method]) {
      return res
        .status(400)
        .json({ success: false, message: 'Missing required fields' });
    }

    if (!hasValidBookingToken(bookingId, req.body.bookingToken)) {
      return res.status(403).json(notAllowed);
    }

    const booking = await getLockedBookingForInvoice(bookingId);

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: 'Booking not found or already confirmed',
      });
    }

    const totalPrice = parseFloat(
      booking.variant_price || booking.service_price,
    );
    const amountPaid = Math.min(
      parseFloat(booking.down_payment_amount),
      totalPrice,
    );

    // a settled earlier payment is marked failed, so one more pass starts the new one
    for (let pass = 0; pass < 2; pass++) {
      const started = await startPaymentAttempt({
        bookingId,
        amount: totalPrice,
        amountPaid,
        method,
      });

      if (started.state === 'ended') return res.status(409).json(windowEnded);

      if (started.state === 'created') {
        const checkout = await startCheckout({
          bookingId,
          payment: started.payment,
          amountPaid,
          method,
        });
        return res.json(checkout);
      }

      const open = started.payment;
      const result = await resolveOpenPayment(bookingId, open, method);

      if (result.action === 'proceed') continue;

      if (result.action === 'paid') {
        return res.json({ success: true, paid: true, paymentId: open.id });
      }

      if (result.action === 'reuse') {
        return res.json({
          success: true,
          redirectUrl: open.checkout_url,
          paymentId: open.id,
          reused: true,
        });
      }

      if (result.action === 'continue') {
        const label = METHOD_LABELS[open.payment_method];
        return res.status(409).json({
          success: false,
          message: `You have a ${label} payment in progress. Continue it, or wait for it to expire before choosing another method.`,
          continueUrl: open.checkout_url,
          paymentId: open.id,
        });
      }

      const message =
        result.action === 'starting'
          ? 'Your payment is starting. Please try again in a moment.'
          : 'We could not close your earlier payment yet. Please try again in a moment.';
      return res.status(409).json({ success: false, message });
    }

    return res.status(409).json({
      success: false,
      message: 'Your payment could not be started. Please try again.',
    });
  } catch (error) {
    console.error('Create e-wallet payment error:', error);
    res.status(500).json({
      success: false,
      message: 'Could not start your payment. Please try again.',
    });
  }
};

const handleEwalletWebhook = async (req, res) => {
  try {
    const token = process.env.XENDIT_WEBHOOK_TOKEN;
    if (!token || req.headers['x-callback-token'] !== token)
      return res.sendStatus(401);

    const { event, data } = req.body;

    if (event !== 'payment.succeeded' || data?.status !== PAID_STATUS) {
      return res.json({ success: true });
    }

    const paymentId = data.reference_id;
    const payment = await getPaymentById(paymentId);

    if (!payment) {
      console.warn(
        '[WEBHOOK] e-wallet payment for an unknown payment:',
        paymentId,
      );
      return res.sendStatus(404);
    }

    const confirmed = await confirmPaidBooking({
      bookingId: payment.booking_id,
      paymentId,
      xenditPaymentRequestId: data.id,
    });

    // a repeat delivery lands here too, a second payment for the booking needs a refund
    if (!confirmed) {
      console.warn(
        '[WEBHOOK] e-wallet payment for an already confirmed booking:',
        paymentId,
        'check xendit for a duplicate charge',
      );
    }

    res.json({ success: true });
  } catch (error) {
    console.error('E-wallet webhook error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

module.exports = { createEwalletPayment, handleEwalletWebhook };
