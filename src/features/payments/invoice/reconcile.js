const { readPayment, confirmIds } = require('../lookup');
const {
  getHeldBookingsWithPayments,
  expireHeldBooking,
} = require('../../bookings/queries');
const { getPaymentsByBooking } = require('./queries');
const { confirmPaidBooking } = require('./confirm');

// decides one held booking from what xendit says about each of its payments
const reconcileBooking = async (booking, onExpired) => {
  const bookingId = booking.id;
  const payments = await getPaymentsByBooking(bookingId);

  let paid = null;
  let allExpired = true;
  let sawInvoice = false;

  for (const payment of payments) {
    let entries;
    try {
      entries = await readPayment(payment);
    } catch (error) {
      // a failed lookup is unknown, never expired
      console.error('[RECONCILE] lookup failed:', payment.id, error.message);
      allExpired = false;
      continue;
    }

    const hit = entries.find((entry) => entry.status === 'paid');
    if (hit) {
      paid = { paymentId: payment.id, entry: hit };
      break;
    }

    // no entries means nothing was ever created at xendit for this payment
    if (entries.length > 0) sawInvoice = true;
    if (!entries.every((entry) => entry.status === 'dead')) allExpired = false;
  }

  if (paid) {
    await confirmPaidBooking({
      bookingId,
      paymentId: paid.paymentId,
      ...confirmIds(paid.entry),
    });
    return 'confirmed';
  }

  if (allExpired) {
    const freed = await expireHeldBooking(bookingId);
    if (!freed) return 'skipped';

    // a real checkout that expired is abandonment, no invoice at all is not the customer's fault
    if (sawInvoice && onExpired) {
      await onExpired(booking.ip_address, booking.user_id);
    }
    return 'expired';
  }

  return 'waiting';
};

const reconcileHeldBookings = async ({ onExpired } = {}) => {
  const held = await getHeldBookingsWithPayments();
  const summary = {
    confirmed: 0,
    expired: 0,
    waiting: 0,
    skipped: 0,
    failed: 0,
  };

  for (const booking of held) {
    try {
      summary[await reconcileBooking(booking, onExpired)]++;
    } catch (error) {
      summary.failed++;
      console.error('[RECONCILE] booking failed:', booking.id, error.message);
    }
  }

  return summary;
};

module.exports = { reconcileHeldBookings };
