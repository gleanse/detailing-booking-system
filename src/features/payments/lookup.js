const { lookupInvoices } = require('./invoice/xendit-lookup');
const { lookupEwalletRequests } = require('./ewallet/xendit');

const PAID = { invoice: ['PAID', 'SETTLED'], ewallet: ['SUCCEEDED'] };
const DEAD = {
  invoice: ['EXPIRED'],
  ewallet: ['CANCELED', 'EXPIRED', 'FAILED'],
};

// a status that is neither paid nor dead is live, it may still take a payment
const classify = (kind, status) => {
  if (PAID[kind].includes(status)) return 'paid';
  if (DEAD[kind].includes(status)) return 'dead';
  return 'live';
};

// everything xendit holds for one payment, throws when xendit does not answer
const readPayment = async (payment) => {
  const kind = payment.payment_method === 'invoice' ? 'invoice' : 'ewallet';
  const found =
    kind === 'invoice'
      ? await lookupInvoices(payment.id)
      : await lookupEwalletRequests(payment.id);

  return (found || []).map((item) => ({
    kind,
    id: item.id,
    raw: item.status,
    status: classify(kind, item.status),
  }));
};

// the id column that confirmPaidBooking stores a paid xendit object in
const confirmIds = (entry) =>
  entry.kind === 'invoice'
    ? { xenditInvoiceId: entry.id }
    : { xenditPaymentRequestId: entry.id };

module.exports = { readPayment, confirmIds };
