// EW1 reconcile and cancel settle e-wallet payments with xendit, a live checkout is never released
// runs the real cron reconcile job and the real release handler against a local database, email redis and xendit are replaced by stubs
require('dotenv').config();

const host = process.env.DB_HOST || '';
const isLocal =
  ['localhost', '127.0.0.1'].includes(host) || host.startsWith('/');
if (!isLocal || process.env.DATABASE_URL) {
  console.error(
    'refusing to run, DB_HOST must be local and DATABASE_URL must be empty',
  );
  process.exit(1);
}

const stub = (modulePath, exports) => {
  const resolved = require.resolve(modulePath);
  require.cache[resolved] = {
    id: resolved,
    filename: resolved,
    loaded: true,
    exports,
  };
};

const email = { sentFor: [] };
stub('../../src/shared/utils/email', {
  sendBookingConfirmationEmail: async (details) => {
    email.sentFor.push(details.id);
  },
});

// every strike goes through incr, so counting incr calls per ip counts strikes
const redis = { incrKeys: [] };
stub('../../src/config/redis', {
  get: async (key) => String(redis.incrKeys.filter((k) => k === key).length),
  ttl: async () => 0,
  incr: async (key) => {
    redis.incrKeys.push(key);
    return 1;
  },
  expire: async () => 1,
  set: async () => 'OK',
  del: async () => 1,
});

// a payment id with no answer set behaves like an unreachable xendit, so stray bookings in the local database are never changed
const xendit = { invoices: {}, requests: {}, expireCalls: [], looked: [] };
const findInvoice = (id) =>
  Object.values(xendit.invoices)
    .filter(Array.isArray)
    .flat()
    .find((invoice) => invoice.id === id);
stub('../../src/config/xendit', {
  xenditClient: {},
  xenditInvoiceClient: {
    getInvoices: async ({ externalId }) => {
      const list = xendit.invoices[externalId];
      if (list === undefined || list === 'throw') {
        throw new Error('xendit is not answering');
      }
      return list.map((invoice) => ({ ...invoice }));
    },
    expireInvoice: async ({ invoiceId }) => {
      xendit.expireCalls.push(invoiceId);
      const invoice = findInvoice(invoiceId);
      invoice.status = 'EXPIRED';
      return { ...invoice };
    },
  },
  xenditPaymentRequestClient: {
    getAllPaymentRequests: async ({ referenceId }) => {
      const id = referenceId[0];
      xendit.looked.push(id);
      const list = xendit.requests[id];
      if (list === undefined || list === 'throw') {
        throw new Error('xendit is not answering');
      }
      return { data: list.map((request) => ({ ...request })) };
    },
  },
});

const pool = require('../../src/config/database');
const { lockSlot } = require('../../src/features/bookings/queries');
const { releaseBookingSlot } = require('../../src/features/bookings/controller');
const { signBookingToken } = require('../../src/features/bookings/booking-token');
const { reconcileBookings } = require('../../src/shared/utils/cron');

const fakeRes = () => {
  const res = { code: 200, body: null };
  res.status = (code) => {
    res.code = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  return res;
};

const release = (bookingId) => {
  const res = fakeRes();
  return releaseBookingSlot(
    { body: { bookingId, bookingToken: signBookingToken(bookingId) } },
    res,
  ).then(() => res);
};

let ipCounter = 0;

// each payment is { method, status }, the status defaults to unpaid
async function newBooking(serviceId, availabilityId, payments, pastHold) {
  const ip = `10.55.0.${++ipCounter}`;
  const booking = await lockSlot({
    availabilityId,
    serviceId,
    variantId: null,
    userId: null,
    ipAddress: ip,
  });

  const paymentIds = [];
  for (const payment of payments) {
    const row = await pool.query(
      `INSERT INTO payments (booking_id, amount, amount_paid, remaining_balance, payment_method, status)
       VALUES ($1, 100, 100, 0, $2, $3) RETURNING id`,
      [booking.id, payment.method, payment.status || 'unpaid'],
    );
    paymentIds.push(row.rows[0].id);
  }

  if (pastHold) {
    await pool.query(
      `UPDATE bookings SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`,
      [booking.id],
    );
  }

  return { bookingId: booking.id, paymentIds, ip };
}

const status = async (id) =>
  (await pool.query(`SELECT booking_status FROM bookings WHERE id = $1`, [id]))
    .rows[0].booking_status;

const paymentRow = async (id) =>
  (
    await pool.query(
      `SELECT payment_method, xendit_invoice_id, xendit_payment_request_id FROM payments WHERE id = $1`,
      [id],
    )
  ).rows[0];

const emails = (bookingId) =>
  email.sentFor.filter((id) => id === bookingId).length;
const strikes = (ip) =>
  redis.incrKeys.filter((key) => key === `abuse:ip:${ip}`).length;
const expired = (invoiceId) => xendit.expireCalls.includes(invoiceId);

const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` (${detail})` : ''}`,
  );
};

const gcash = { method: 'gcash' };
const invoice = { method: 'invoice' };

(async () => {
  const service = await pool.query(
    `INSERT INTO services (name, price, down_payment_amount) VALUES ('ewallet settle test', 1, 1) RETURNING id`,
  );
  const serviceId = service.rows[0].id;
  const slot = await pool.query(
    `INSERT INTO availability (service_id, date, capacity, is_open)
     VALUES ($1, CURRENT_DATE + 1, 40, true) RETURNING id`,
    [serviceId],
  );
  const availabilityId = slot.rows[0].id;

  let t;
  let s;
  let res;
  let row;

  // reconcile: a succeeded e-wallet payment confirms the booking
  t = await newBooking(serviceId, availabilityId, [gcash], true);
  xendit.requests[t.paymentIds[0]] = [{ id: 'pr_paid', status: 'SUCCEEDED' }];
  await reconcileBookings();
  s = await status(t.bookingId);
  row = await paymentRow(t.paymentIds[0]);
  check(
    'EW1 reconcile: a SUCCEEDED e-wallet payment confirms the booking',
    s === 'confirmed',
    `status ${s}`,
  );
  check(
    'EW1 and sends one email with no strike',
    emails(t.bookingId) === 1 && strikes(t.ip) === 0,
    `${emails(t.bookingId)} emails, ${strikes(t.ip)} strikes`,
  );
  check(
    'EW1 and stores the request id, not an invoice id',
    row.xendit_payment_request_id === 'pr_paid' &&
      row.xendit_invoice_id === null,
    `${row.xendit_payment_request_id} / ${row.xendit_invoice_id}`,
  );
  await reconcileBookings();
  check(
    'EW1 running again sends no second email',
    emails(t.bookingId) === 1,
    `${emails(t.bookingId)} emails`,
  );

  // reconcile: a checkout that is still open is never released
  t = await newBooking(serviceId, availabilityId, [gcash], true);
  xendit.requests[t.paymentIds[0]] = [
    { id: 'pr_live', status: 'REQUIRES_ACTION' },
  ];
  await reconcileBookings();
  s = await status(t.bookingId);
  check(
    'EW1 reconcile: a REQUIRES_ACTION payment stays locked with no strike',
    s === 'locked' && strikes(t.ip) === 0,
    `status ${s}`,
  );

  // reconcile: a status we do not know counts as live
  t = await newBooking(serviceId, availabilityId, [gcash], true);
  xendit.requests[t.paymentIds[0]] = [
    { id: 'pr_new', status: 'SOMETHING_NEW' },
  ];
  await reconcileBookings();
  s = await status(t.bookingId);
  check(
    'EW1 reconcile: an unknown status stays locked',
    s === 'locked',
    `status ${s}`,
  );

  // reconcile: dead checkouts free the booking as abandonment
  for (const dead of ['EXPIRED', 'CANCELED', 'FAILED']) {
    t = await newBooking(serviceId, availabilityId, [gcash], true);
    xendit.requests[t.paymentIds[0]] = [{ id: `pr_${dead}`, status: dead }];
    await reconcileBookings();
    s = await status(t.bookingId);
    check(
      `EW1 reconcile: a ${dead} e-wallet payment frees the booking with one strike`,
      s === 'expired' && strikes(t.ip) === 1,
      `status ${s}, ${strikes(t.ip)} strikes`,
    );
  }

  // reconcile: no request at xendit frees the booking without a strike
  t = await newBooking(serviceId, availabilityId, [gcash], true);
  xendit.requests[t.paymentIds[0]] = [];
  await reconcileBookings();
  s = await status(t.bookingId);
  check(
    'EW1 reconcile: no payment request frees the booking with no strike',
    s === 'expired' && strikes(t.ip) === 0,
    `status ${s}, ${strikes(t.ip)} strikes`,
  );

  // reconcile: an unreachable xendit never frees anything
  t = await newBooking(serviceId, availabilityId, [gcash], true);
  xendit.requests[t.paymentIds[0]] = 'throw';
  await reconcileBookings();
  await reconcileBookings();
  s = await status(t.bookingId);
  check(
    'EW1 reconcile: a failing e-wallet lookup stays locked across runs',
    s === 'locked' && strikes(t.ip) === 0,
    `status ${s}`,
  );

  // reconcile: a payment marked failed that was paid anyway still confirms
  t = await newBooking(
    serviceId,
    availabilityId,
    [{ method: 'gcash', status: 'failed' }],
    true,
  );
  xendit.requests[t.paymentIds[0]] = [{ id: 'pr_late', status: 'SUCCEEDED' }];
  await reconcileBookings();
  s = await status(t.bookingId);
  check(
    'EW1 reconcile: a SUCCEEDED request on a failed row still confirms',
    s === 'confirmed',
    `status ${s}`,
  );

  // reconcile: an expired invoice next to a live e-wallet payment stays locked
  t = await newBooking(serviceId, availabilityId, [invoice, gcash], true);
  xendit.invoices[t.paymentIds[0]] = [{ id: 'inv_old', status: 'EXPIRED' }];
  xendit.requests[t.paymentIds[1]] = [
    { id: 'pr_open', status: 'ACCEPTING_PAYMENTS' },
  ];
  await reconcileBookings();
  s = await status(t.bookingId);
  check(
    'EW1 reconcile: EXPIRED invoice plus a live e-wallet payment stays locked',
    s === 'locked',
    `status ${s}`,
  );

  // reconcile: an expired invoice next to a dead e-wallet payment frees the booking
  t = await newBooking(serviceId, availabilityId, [invoice, gcash], true);
  xendit.invoices[t.paymentIds[0]] = [{ id: 'inv_old2', status: 'EXPIRED' }];
  xendit.requests[t.paymentIds[1]] = [{ id: 'pr_gone', status: 'EXPIRED' }];
  await reconcileBookings();
  s = await status(t.bookingId);
  check(
    'EW1 reconcile: EXPIRED invoice plus a dead e-wallet payment frees the booking',
    s === 'expired',
    `status ${s}`,
  );

  // cancel: a live checkout refuses the cancel, it cannot be closed from here
  t = await newBooking(serviceId, availabilityId, [gcash], false);
  xendit.requests[t.paymentIds[0]] = [
    { id: 'pr_c1', status: 'REQUIRES_ACTION' },
  ];
  res = await release(t.bookingId);
  s = await status(t.bookingId);
  check(
    'EW1 cancel: a live e-wallet payment answers 409 paymentStarted',
    res.code === 409 && res.body.paymentStarted === true,
    `answered ${res.code}`,
  );
  check(
    'EW1 and the booking stays locked with no strike',
    s === 'locked' && strikes(t.ip) === 0,
    `status ${s}, ${strikes(t.ip)} strikes`,
  );

  // cancel: a succeeded payment confirms the booking instead of cancelling it
  t = await newBooking(serviceId, availabilityId, [gcash], false);
  xendit.requests[t.paymentIds[0]] = [{ id: 'pr_c2', status: 'SUCCEEDED' }];
  res = await release(t.bookingId);
  s = await status(t.bookingId);
  row = await paymentRow(t.paymentIds[0]);
  check(
    'EW1 cancel: a SUCCEEDED e-wallet payment answers confirmed with the payment id',
    res.code === 200 &&
      res.body.confirmed === true &&
      res.body.paymentId === t.paymentIds[0],
    `answered ${res.code}`,
  );
  check(
    'EW1 and the booking is confirmed with one email and no strike',
    s === 'confirmed' && emails(t.bookingId) === 1 && strikes(t.ip) === 0,
    `status ${s}, ${emails(t.bookingId)} emails`,
  );
  check(
    'EW1 and the request id is stored',
    row.xendit_payment_request_id === 'pr_c2',
    `${row.xendit_payment_request_id}`,
  );

  // cancel: a dead checkout releases the booking with one strike
  t = await newBooking(serviceId, availabilityId, [gcash], false);
  xendit.requests[t.paymentIds[0]] = [{ id: 'pr_c3', status: 'CANCELED' }];
  res = await release(t.bookingId);
  s = await status(t.bookingId);
  check(
    'EW1 cancel: a CANCELED e-wallet payment releases the booking with one strike',
    res.code === 200 && s === 'expired' && strikes(t.ip) === 1,
    `status ${s}, ${strikes(t.ip)} strikes`,
  );

  // cancel: no request at xendit releases the booking
  t = await newBooking(serviceId, availabilityId, [gcash], false);
  xendit.requests[t.paymentIds[0]] = [];
  res = await release(t.bookingId);
  s = await status(t.bookingId);
  check(
    'EW1 cancel: no payment request releases the booking',
    res.code === 200 && s === 'expired',
    `status ${s}`,
  );

  // cancel: an unreachable xendit refuses the cancel
  t = await newBooking(serviceId, availabilityId, [gcash], false);
  xendit.requests[t.paymentIds[0]] = 'throw';
  res = await release(t.bookingId);
  s = await status(t.bookingId);
  check(
    'EW1 cancel: an unreachable xendit answers 409 and keeps the booking locked',
    res.code === 409 && s === 'locked' && strikes(t.ip) === 0,
    `answered ${res.code}, status ${s}`,
  );

  // cancel: a pending invoice is expired and a dead e-wallet payment is ignored
  t = await newBooking(serviceId, availabilityId, [invoice, gcash], false);
  xendit.invoices[t.paymentIds[0]] = [{ id: 'inv_m1', status: 'PENDING' }];
  xendit.requests[t.paymentIds[1]] = [{ id: 'pr_m1', status: 'EXPIRED' }];
  res = await release(t.bookingId);
  s = await status(t.bookingId);
  check(
    'EW1 cancel: the pending invoice is expired and the booking is released',
    expired('inv_m1') && res.code === 200 && s === 'expired',
    `answered ${res.code}, status ${s}`,
  );

  // cancel: a dead invoice next to a live e-wallet payment refuses the cancel
  t = await newBooking(serviceId, availabilityId, [invoice, gcash], false);
  xendit.invoices[t.paymentIds[0]] = [{ id: 'inv_m2', status: 'EXPIRED' }];
  xendit.requests[t.paymentIds[1]] = [
    { id: 'pr_m2', status: 'REQUIRES_ACTION' },
  ];
  res = await release(t.bookingId);
  s = await status(t.bookingId);
  check(
    'EW1 cancel: EXPIRED invoice plus a live e-wallet payment keeps the booking locked',
    res.code === 409 && s === 'locked' && !expired('inv_m2'),
    `answered ${res.code}, status ${s}`,
  );

  await pool.query(
    `DELETE FROM payments WHERE booking_id IN (SELECT id FROM bookings WHERE availability_id = $1)`,
    [availabilityId],
  );
  await pool.query(
    `DELETE FROM booking_status_logs WHERE booking_id IN (SELECT id FROM bookings WHERE availability_id = $1)`,
    [availabilityId],
  );
  await pool.query(`DELETE FROM bookings WHERE availability_id = $1`, [
    availabilityId,
  ]);
  await pool.query(`DELETE FROM availability WHERE id = $1`, [availabilityId]);
  await pool.query(`DELETE FROM services WHERE id = $1`, [serviceId]);

  const all = results.every(Boolean);
  console.log(`${results.filter(Boolean).length} of ${results.length} checks`);
  console.log(all ? 'RESULT: PASS' : 'RESULT: FAIL');
  await pool.end();
  process.exit(all ? 0 : 1);
})();
