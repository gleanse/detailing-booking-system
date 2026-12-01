const { EWALLET_CHANNELS, createEwalletRequest } = require('./xendit');
const { saveEwalletRequest } = require('./queries');
const {
  markPaymentFailed,
  getLockedBookingForPayment,
  extendHoldForPayment,
  getPaymentById,
} = require('../queries');
const { runCheckout, blockedResponse } = require('../checkout');
const { confirmPaidBooking } = require('../invoice/confirm');
const {
  hasValidBookingToken,
  notAllowed,
} = require('../../bookings/booking-token');

const PAID_STATUS = 'SUCCEEDED';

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

    const booking = await getLockedBookingForPayment(bookingId);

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

    const result = await runCheckout({
      bookingId,
      method,
      amount: totalPrice,
      amountPaid,
    });

    if (result.outcome === 'created') {
      const checkout = await startCheckout({
        bookingId,
        payment: result.payment,
        amountPaid,
        method,
      });
      return res.json(checkout);
    }

    if (result.outcome === 'paid') {
      return res.json({
        success: true,
        paid: true,
        paymentId: result.payment.id,
      });
    }

    if (result.outcome === 'reuse') {
      return res.json({
        success: true,
        redirectUrl: result.payment.checkout_url,
        paymentId: result.payment.id,
        reused: true,
      });
    }

    const blocked = blockedResponse(result);
    return res.status(blocked.status).json(blocked.body);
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
      xenditPaymentRequestId: data.payment_request_id,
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
