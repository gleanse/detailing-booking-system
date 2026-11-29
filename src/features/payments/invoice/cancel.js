const { getPaymentsByBooking } = require('./queries');
const { confirmPaidBooking } = require('./confirm');
const { expireInvoice } = require('./xendit-lookup');
const { readPayment, confirmIds } = require('../lookup');

const isPaid = (found) => found.entry.status === 'paid';
const isDead = (found) => found.entry.status === 'dead';

// only invoices can be expired from here, an e-wallet checkout has to run out by itself
const isPendingInvoice = (found) =>
  found.entry.kind === 'invoice' && found.entry.raw === 'PENDING';

// reads every xendit object of the booking and throws when xendit does not answer
const readAll = async (payments) => {
  const found = [];
  for (const payment of payments) {
    for (const entry of await readPayment(payment)) {
      found.push({ paymentId: payment.id, entry });
    }
  }
  return found;
};

const expirePending = async (found) => {
  for (const { entry } of found.filter(isPendingInvoice)) {
    try {
      await expireInvoice(entry.id);
    } catch (error) {
      // the next read shows whether it is still open or was paid a moment ago
      console.error('[CANCEL] expire failed:', entry.id, error.message);
    }
  }
};

// settles every invoice of a held booking with xendit before the booking is released
const cancelHeldBooking = async (bookingId) => {
  const payments = await getPaymentsByBooking(bookingId);

  let found;
  try {
    found = await readAll(payments);
    if (!found.some(isPaid) && found.some(isPendingInvoice)) {
      await expirePending(found);
      found = await readAll(payments);
    }
  } catch (error) {
    console.error('[CANCEL] xendit not answering:', error.message);
    return { outcome: 'refused' };
  }

  const paid = found.find(isPaid);
  if (paid) {
    await confirmPaidBooking({
      bookingId,
      paymentId: paid.paymentId,
      ...confirmIds(paid.entry),
    });
    return { outcome: 'confirmed', paymentId: paid.paymentId };
  }

  // anything that is not expired may still take a payment, so the booking stays
  if (!found.every(isDead)) return { outcome: 'refused' };

  return { outcome: 'released' };
};

module.exports = { cancelHeldBooking };
