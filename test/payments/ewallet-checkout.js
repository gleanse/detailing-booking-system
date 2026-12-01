// EW2 e-wallet checkout, the one live payment rule and the e-wallet webhook
// runs the real create handler, the real payment attempt lock and the real webhook handler against a local database, email redis and xendit are replaced by stubs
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

process.env.XENDIT_WEBHOOK_TOKEN = 'test-webhook-token';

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

stub('../../src/config/redis', {
  get: async () => null,
  ttl: async () => 0,
  incr: async () => 1,
  expire: async () => 1,
  set: async () => 'OK',
  del: async () => 1,
});

// the e-wallet stub remembers every request it creates, a test changes its status to play what xendit says
const xendit = {
  created: [],
  requests: {},
  invoices: {},
  expireCalls: [],
  failNextCreate: false,
  createDelayMs: 0,
};
const findInvoice = (id) =>
  Object.values(xendit.invoices)
    .filter(Array.isArray)
    .flat()
    .find((invoice) => invoice.id === id);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

stub('../../src/config/xendit', {
  xenditClient: {},
  xenditInvoiceClient: {
    getInvoices: async ({ externalId }) => {
      const list = xendit.invoices[externalId];
      if (list === undefined) throw new Error('xendit is not answering');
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
    createPaymentRequest: async ({ data }) => {
      if (xendit.createDelayMs) await sleep(xendit.createDelayMs);
      if (xendit.failNextCreate) {
        xendit.failNextCreate = false;
        throw new Error('boom internal xendit failure');
      }
      const number = xendit.created.length + 1;
      xendit.created.push(data);
      const id = `pr_test_${number}`;
      xendit.requests[data.referenceId] = [{ id, status: 'REQUIRES_ACTION' }];
      return {
        id,
        actions: [{ urlType: 'WEB', url: `https://ewallet.test/${number}` }],
      };
    },
    getAllPaymentRequests: async ({ referenceId }) => {
      const list = xendit.requests[referenceId[0]];
      if (list === undefined) throw new Error('xendit is not answering');
      return { data: list.map((request) => ({ ...request })) };
    },
  },
});

const logs = { warn: [], error: [] };
console.warn = (...args) => logs.warn.push(args.join(' '));
console.error = (...args) => logs.error.push(args.join(' '));

const pool = require('../../src/config/database');
const { lockSlot } = require('../../src/features/bookings/queries');
const {
  signBookingToken,
} = require('../../src/features/bookings/booking-token');
const {
  createEwalletPayment,
  handleEwalletWebhook,
} = require('../../src/features/payments/ewallet/controller');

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
  res.sendStatus = (code) => {
    res.code = code;
    return res;
  };
  return res;
};

const press = async (bookingId, method, overrides = {}) => {
  const res = fakeRes();
  await createEwalletPayment(
    {
      body: {
        bookingId,
        method,
        bookingToken: signBookingToken(bookingId),
        ...overrides,
      },
    },
    res,
  );
  return res;
};

const webhook = async (body, token = process.env.XENDIT_WEBHOOK_TOKEN) => {
  const res = fakeRes();
  await handleEwalletWebhook(
    { headers: { 'x-callback-token': token }, body },
    res,
  );
  return res;
};

const succeeded = (paymentId, requestId) => ({
  event: 'payment.succeeded',
  data: {
    id: `pymt_${requestId}`,
    status: 'SUCCEEDED',
    reference_id: paymentId,
    payment_request_id: requestId,
  },
});

let ipCounter = 0;

async function newBooking(serviceId, availabilityId) {
  const booking = await lockSlot({
    availabilityId,
    serviceId,
    variantId: null,
    userId: null,
    ipAddress: `10.66.0.${++ipCounter}`,
  });
  return booking.id;
}

async function insertPayment(bookingId, { method, url, ageMinutes = 0 }) {
  const row = await pool.query(
    `INSERT INTO payments (booking_id, amount, amount_paid, remaining_balance, payment_method, status, checkout_url, xendit_invoice_id, created_at)
     VALUES ($1, 1000, 300, 700, $2, 'unpaid', $3, $4, NOW() - make_interval(mins => $5)) RETURNING id`,
    [
      bookingId,
      method,
      url || null,
      method === 'invoice' ? 'inv_seed' : null,
      ageMinutes,
    ],
  );
  return row.rows[0].id;
}

const rowsOf = async (bookingId) =>
  (
    await pool.query(
      `SELECT id, status, payment_method, checkout_url, xendit_payment_request_id, amount, amount_paid, remaining_balance
       FROM payments WHERE booking_id = $1 ORDER BY created_at, id`,
      [bookingId],
    )
  ).rows;

const bookingState = async (id) =>
  (
    await pool.query(
      `SELECT booking_status, queue_number, (expires_at > NOW() + INTERVAL '15 minutes') AS held_long FROM bookings WHERE id = $1`,
      [id],
    )
  ).rows[0];

const emails = (bookingId) =>
  email.sentFor.filter((id) => id === bookingId).length;

const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` (${detail})` : ''}`,
  );
};

(async () => {
  const service = await pool.query(
    `INSERT INTO services (name, price, down_payment_amount) VALUES ('ewallet checkout test', 1000, 300) RETURNING id`,
  );
  const serviceId = service.rows[0].id;
  const slot = await pool.query(
    `INSERT INTO availability (service_id, date, capacity, is_open)
     VALUES ($1, CURRENT_DATE + 1, 60, true) RETURNING id`,
    [serviceId],
  );
  const availabilityId = slot.rows[0].id;

  let b;
  let res;
  let again;
  let rows;
  let before;
  let state;

  // one press creates the payment with the deposit amount
  b = await newBooking(serviceId, availabilityId);
  before = xendit.created.length;
  res = await press(b, 'gcash');
  rows = await rowsOf(b);
  state = await bookingState(b);
  const call = xendit.created[before];
  check(
    'EW2 create: the first press answers the redirect url and the payment id',
    res.code === 200 &&
      res.body.success === true &&
      res.body.redirectUrl ===
        'https://ewallet.test/' + xendit.created.length &&
      res.body.paymentId === rows[0].id,
    `answered ${res.code}`,
  );
  check(
    'EW2 and the payment row holds the method, the amounts, the request id and the url',
    rows.length === 1 &&
      rows[0].payment_method === 'gcash' &&
      Number(rows[0].amount) === 1000 &&
      Number(rows[0].amount_paid) === 300 &&
      Number(rows[0].remaining_balance) === 700 &&
      rows[0].xendit_payment_request_id ===
        `pr_test_${xendit.created.length}` &&
      rows[0].checkout_url === res.body.redirectUrl,
    JSON.stringify(rows[0]),
  );
  check(
    'EW2 and xendit is asked for the deposit on the gcash channel with the payment id as reference',
    xendit.created.length === before + 1 &&
      call.amount === 300 &&
      call.referenceId === rows[0].id &&
      call.paymentMethod.ewallet.channelCode === 'GCASH' &&
      call.paymentMethod.ewallet.channelProperties.successReturnUrl.endsWith(
        `/booking/success?external_id=${rows[0].id}`,
      ) &&
      call.paymentMethod.ewallet.channelProperties.cancelReturnUrl.endsWith(
        '/booking/failed',
      ),
    `amount ${call.amount}, channel ${call.paymentMethod.ewallet.channelCode}`,
  );
  check(
    'EW2 and the hold is pushed out past the payment window',
    state.held_long === true,
  );
  const firstBooking = b;
  const firstPaymentId = rows[0].id;
  const firstUrl = res.body.redirectUrl;

  // pressing the same method again gives the same checkout
  before = xendit.created.length;
  again = await press(firstBooking, 'gcash');
  rows = await rowsOf(firstBooking);
  check(
    'EW2 same method again: answers the same url marked reused',
    again.code === 200 &&
      again.body.reused === true &&
      again.body.redirectUrl === firstUrl &&
      again.body.paymentId === firstPaymentId,
    `answered ${again.code}`,
  );
  check(
    'EW2 and no second payment or xendit request is created',
    rows.length === 1 && xendit.created.length === before,
    `${rows.length} payment rows`,
  );

  // a different method while the first checkout is live is refused with a way back
  before = xendit.created.length;
  again = await press(firstBooking, 'maya');
  rows = await rowsOf(firstBooking);
  check(
    'EW2 other method while live: answers 409 with the open checkout to continue',
    again.code === 409 &&
      again.body.continueUrl === firstUrl &&
      again.body.paymentId === firstPaymentId &&
      /GCash/.test(again.body.message),
    `answered ${again.code}`,
  );
  check(
    'EW2 and no second payment or xendit request is created',
    rows.length === 1 && xendit.created.length === before,
    `${rows.length} payment rows`,
  );

  // once the first checkout is dead a different method starts fresh
  xendit.requests[firstPaymentId] = [{ id: 'pr_dead', status: 'CANCELED' }];
  before = xendit.created.length;
  again = await press(firstBooking, 'maya');
  rows = await rowsOf(firstBooking);
  check(
    'EW2 other method after the first checkout died: answers a new url',
    again.code === 200 &&
      again.body.redirectUrl !== firstUrl &&
      again.body.paymentId !== firstPaymentId,
    `answered ${again.code}`,
  );
  check(
    'EW2 and the dead payment is marked failed next to a new maya payment',
    rows.length === 2 &&
      rows[0].status === 'failed' &&
      rows[1].status === 'unpaid' &&
      rows[1].payment_method === 'maya',
    rows.map((r) => `${r.payment_method}:${r.status}`).join(' '),
  );
  check(
    'EW2 and xendit is asked on the maya channel',
    xendit.created.length === before + 1 &&
      xendit.created[before].paymentMethod.ewallet.channelCode === 'PAYMAYA' &&
      !!xendit.created[before].paymentMethod.ewallet.channelProperties
        .cancelReturnUrl,
  );

  // the same method after a dead checkout also starts fresh, never reuses a dead page
  b = await newBooking(serviceId, availabilityId);
  res = await press(b, 'gcash');
  xendit.requests[res.body.paymentId] = [{ id: 'pr_x', status: 'EXPIRED' }];
  again = await press(b, 'gcash');
  rows = await rowsOf(b);
  check(
    'EW2 same method after the checkout died: a new payment, not the dead page',
    again.code === 200 &&
      again.body.reused !== true &&
      again.body.paymentId !== res.body.paymentId &&
      rows.length === 2 &&
      rows[0].status === 'failed',
    rows.map((r) => r.status).join(' '),
  );

  // an open invoice is expired at xendit before the e-wallet payment starts
  b = await newBooking(serviceId, availabilityId);
  const invoiceId = await insertPayment(b, {
    method: 'invoice',
    url: 'https://checkout.test/inv',
  });
  xendit.invoices[invoiceId] = [{ id: 'inv_switch', status: 'PENDING' }];
  res = await press(b, 'gcash');
  rows = await rowsOf(b);
  check(
    'EW2 invoice then gcash: the pending invoice is expired at xendit',
    xendit.expireCalls.includes('inv_switch'),
  );
  check(
    'EW2 and the invoice payment is marked failed next to a new gcash payment',
    res.code === 200 &&
      rows.length === 2 &&
      rows[0].status === 'failed' &&
      rows[1].payment_method === 'gcash' &&
      rows[1].status === 'unpaid',
    rows.map((r) => `${r.payment_method}:${r.status}`).join(' '),
  );

  // an invoice that was paid in the meantime confirms the booking instead
  b = await newBooking(serviceId, availabilityId);
  const paidInvoiceId = await insertPayment(b, {
    method: 'invoice',
    url: 'https://checkout.test/paid',
  });
  xendit.invoices[paidInvoiceId] = [{ id: 'inv_paid', status: 'PAID' }];
  before = xendit.created.length;
  res = await press(b, 'gcash');
  rows = await rowsOf(b);
  state = await bookingState(b);
  check(
    'EW2 invoice paid meanwhile: answers paid with the invoice payment id',
    res.code === 200 &&
      res.body.paid === true &&
      res.body.paymentId === paidInvoiceId,
    `answered ${res.code}`,
  );
  check(
    'EW2 and the booking is confirmed with one email',
    state.booking_status === 'confirmed' && emails(b) === 1,
    `status ${state.booking_status}, ${emails(b)} emails`,
  );
  check(
    'EW2 and no new payment or xendit request is created',
    rows.length === 1 && xendit.created.length === before,
    `${rows.length} payment rows`,
  );

  // an e-wallet payment that succeeded meanwhile confirms the booking when another method is pressed
  b = await newBooking(serviceId, availabilityId);
  res = await press(b, 'gcash');
  xendit.requests[res.body.paymentId] = [{ id: 'pr_s7', status: 'SUCCEEDED' }];
  again = await press(b, 'maya');
  rows = await rowsOf(b);
  state = await bookingState(b);
  check(
    'EW2 e-wallet paid meanwhile: answers paid and the booking is confirmed',
    again.code === 200 &&
      again.body.paid === true &&
      state.booking_status === 'confirmed' &&
      emails(b) === 1,
    `answered ${again.code}, status ${state.booking_status}`,
  );
  check(
    'EW2 and the request id is stored with no second payment',
    rows.length === 1 && rows[0].xendit_payment_request_id === 'pr_s7',
    `${rows.length} rows, ${rows[0].xendit_payment_request_id}`,
  );

  // a payment still being created by another request is not duplicated
  b = await newBooking(serviceId, availabilityId);
  await insertPayment(b, { method: 'gcash' });
  before = xendit.created.length;
  res = await press(b, 'gcash');
  rows = await rowsOf(b);
  check(
    'EW2 payment still starting: answers 409 and creates nothing',
    res.code === 409 &&
      /starting/.test(res.body.message) &&
      rows.length === 1 &&
      xendit.created.length === before,
    `answered ${res.code}`,
  );

  // a payment row whose creation was abandoned never blocks a retry
  b = await newBooking(serviceId, availabilityId);
  await insertPayment(b, { method: 'gcash', ageMinutes: 1 });
  res = await press(b, 'gcash');
  rows = await rowsOf(b);
  check(
    'EW2 abandoned payment with no url: a retry starts a new payment',
    res.code === 200 && rows.length === 2 && rows[1].status === 'unpaid',
    `answered ${res.code}, ${rows.length} payment rows`,
  );

  // after the payment window a new attempt is refused
  b = await newBooking(serviceId, availabilityId);
  await insertPayment(b, {
    method: 'gcash',
    url: 'https://ewallet.test/old',
    ageMinutes: 15,
  });
  before = xendit.created.length;
  res = await press(b, 'maya');
  rows = await rowsOf(b);
  check(
    'EW2 after the window: answers 409 window ended and creates nothing',
    res.code === 409 &&
      /window has ended/.test(res.body.message) &&
      rows.length === 1 &&
      xendit.created.length === before,
    `answered ${res.code}`,
  );

  // a failing xendit marks the attempt failed and the customer can try again
  b = await newBooking(serviceId, availabilityId);
  xendit.failNextCreate = true;
  res = await press(b, 'gcash');
  rows = await rowsOf(b);
  check(
    'EW2 xendit failure: answers 500 without the internal error text',
    res.code === 500 &&
      res.body.success === false &&
      !/boom/.test(JSON.stringify(res.body)),
    `answered ${res.code}`,
  );
  check(
    'EW2 and the attempt is marked failed',
    rows.length === 1 && rows[0].status === 'failed',
    rows.map((r) => r.status).join(' '),
  );
  again = await press(b, 'gcash');
  rows = await rowsOf(b);
  check(
    'EW2 and a retry starts a new payment',
    again.code === 200 &&
      rows.length === 2 &&
      rows[0].status === 'failed' &&
      rows[1].status === 'unpaid',
    rows.map((r) => r.status).join(' '),
  );

  // the lock: many presses at once create one payment
  b = await newBooking(serviceId, availabilityId);
  before = xendit.created.length;
  xendit.createDelayMs = 150;
  const storm = await Promise.all(
    Array.from({ length: 20 }, () => press(b, 'gcash')),
  );
  xendit.createDelayMs = 0;
  rows = await rowsOf(b);
  const created = storm.filter((r) => r.code === 200 && !r.body.reused);
  const refused = storm.filter((r) => r.code === 409);
  const reused = storm.filter((r) => r.code === 200 && r.body.reused);
  check(
    'EW2 lock: 20 presses at once create one payment row',
    rows.length === 1,
    `${rows.length} payment rows`,
  );
  check(
    'EW2 and ask xendit once',
    xendit.created.length === before + 1,
    `${xendit.created.length - before} xendit requests`,
  );
  check(
    'EW2 and exactly one press is answered as the new payment, the rest wait or reuse it',
    created.length === 1 &&
      created.length + refused.length + reused.length === 20,
    `${created.length} created, ${reused.length} reused, ${refused.length} refused`,
  );
  check(
    'EW2 and no press fails with an error',
    storm.every((r) => r.code === 200 || r.code === 409),
    storm.map((r) => r.code).join(','),
  );

  // request validation
  b = await newBooking(serviceId, availabilityId);
  res = await press(b, 'paypal');
  check('EW2 an unknown method answers 400', res.code === 400);
  res = await press(b, 'gcash', { bookingToken: 'not-a-token' });
  check('EW2 a bad booking token answers 403', res.code === 403);
  res = await press('00000000-0000-0000-0000-000000000000', 'gcash', {
    bookingToken: signBookingToken('00000000-0000-0000-0000-000000000000'),
  });
  check('EW2 an unknown booking answers 404', res.code === 404);
  await pool.query(
    `UPDATE bookings SET booking_status = 'confirmed' WHERE id = $1`,
    [b],
  );
  res = await press(b, 'gcash');
  rows = await rowsOf(b);
  check(
    'EW2 a booking that is not held answers 404 and creates nothing',
    res.code === 404 && rows.length === 0,
    `answered ${res.code}`,
  );

  // the webhook
  b = await newBooking(serviceId, availabilityId);
  res = await press(b, 'gcash');
  const payId = res.body.paymentId;

  res = await webhook(succeeded(payId, 'pr_w'), 'wrong-token');
  state = await bookingState(b);
  check(
    'EW2 webhook: a wrong token answers 401 and changes nothing',
    res.code === 401 && state.booking_status === 'locked',
    `answered ${res.code}`,
  );

  res = await webhook({
    event: 'payment.failed',
    data: { status: 'FAILED', reference_id: payId, id: 'pr_w' },
  });
  state = await bookingState(b);
  check(
    'EW2 webhook: another event is accepted and changes nothing',
    res.code === 200 && state.booking_status === 'locked',
    `answered ${res.code}`,
  );

  res = await webhook({
    event: 'payment.succeeded',
    data: { status: 'PENDING', reference_id: payId, id: 'pr_w' },
  });
  state = await bookingState(b);
  check(
    'EW2 webhook: a payment.succeeded event that is not SUCCEEDED changes nothing',
    res.code === 200 && state.booking_status === 'locked',
    `answered ${res.code}`,
  );

  res = await webhook(
    succeeded('00000000-0000-0000-0000-000000000000', 'pr_x'),
  );
  check(
    'EW2 webhook: a payment that does not exist answers 404',
    res.code === 404,
    `answered ${res.code}`,
  );

  res = await webhook(succeeded(payId, 'pr_w'));
  state = await bookingState(b);
  rows = await rowsOf(b);
  const queue = state.queue_number;
  check(
    'EW2 webhook: a succeeded payment confirms the booking',
    res.code === 200 && state.booking_status === 'confirmed' && queue !== null,
    `answered ${res.code}, status ${state.booking_status}`,
  );
  check(
    'EW2 and stores the request id from the webhook with one email',
    rows[0].status === 'paid' &&
      rows[0].xendit_payment_request_id === 'pr_w' &&
      emails(b) === 1,
    `${rows[0].status}, ${rows[0].xendit_payment_request_id}, ${emails(b)} emails`,
  );

  const warnsBefore = logs.warn.length;
  res = await webhook(succeeded(payId, 'pr_w'));
  state = await bookingState(b);
  check(
    'EW2 webhook: a repeat delivery answers 200, sends no second email and keeps the queue number',
    res.code === 200 && emails(b) === 1 && state.queue_number === queue,
    `answered ${res.code}, ${emails(b)} emails`,
  );
  check(
    'EW2 and the repeat is logged as a possible duplicate charge',
    logs.warn.length === warnsBefore + 1 &&
      /already confirmed booking/.test(logs.warn[logs.warn.length - 1]),
    `${logs.warn.length - warnsBefore} warnings`,
  );

  // a delivery without the payment request id keeps the id saved at creation
  b = await newBooking(serviceId, availabilityId);
  res = await press(b, 'gcash');
  rows = await rowsOf(b);
  const createdRequestId = rows[0].xendit_payment_request_id;
  await webhook({
    event: 'payment.succeeded',
    data: {
      id: 'pymt_only',
      status: 'SUCCEEDED',
      reference_id: res.body.paymentId,
    },
  });
  rows = await rowsOf(b);
  check(
    'EW2 webhook without a payment request id keeps the id saved at creation',
    rows[0].status === 'paid' &&
      rows[0].xendit_payment_request_id === createdRequestId,
    `${rows[0].status}, ${rows[0].xendit_payment_request_id}`,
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
