// IV1 invoice checkout on the shared payment rule
// runs the real createInvoice handler and the real e-wallet handler against a local database, email redis and xendit are replaced by stubs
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

stub('../../src/config/redis', {
  get: async () => null,
  ttl: async () => 0,
  incr: async () => 1,
  expire: async () => 1,
  set: async () => 'OK',
  del: async () => 1,
});

// the xendit stub remembers every invoice and e-wallet request it creates, a test changes their status to play what xendit says
const xendit = {
  invoiceCalls: 0,
  requestCalls: 0,
  invoices: {},
  requests: {},
  expireCalls: [],
  failNextInvoice: false,
  createDelayMs: 0,
};
const findInvoice = (id) =>
  Object.values(xendit.invoices)
    .flat()
    .find((invoice) => invoice.id === id);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

stub('../../src/config/xendit', {
  xenditClient: {},
  xenditInvoiceClient: {
    createInvoice: async ({ data }) => {
      if (xendit.createDelayMs) await sleep(xendit.createDelayMs);
      if (xendit.failNextInvoice) {
        xendit.failNextInvoice = false;
        throw new Error('boom internal xendit failure');
      }
      const number = ++xendit.invoiceCalls;
      const id = `inv_test_${number}`;
      xendit.invoices[data.externalId] = [{ id, status: 'PENDING' }];
      return { id, invoiceUrl: `https://checkout.test/${number}` };
    },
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
      const number = ++xendit.requestCalls;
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
  createInvoice,
} = require('../../src/features/payments/invoice/controller');
const {
  createEwalletPayment,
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

const pressInvoice = async (bookingId, overrides = {}) => {
  const res = fakeRes();
  await createInvoice(
    {
      body: {
        bookingId,
        bookingToken: signBookingToken(bookingId),
        ...overrides,
      },
    },
    res,
  );
  return res;
};

const pressEwallet = async (bookingId, method) => {
  const res = fakeRes();
  await createEwalletPayment(
    {
      body: { bookingId, method, bookingToken: signBookingToken(bookingId) },
    },
    res,
  );
  return res;
};

let ipCounter = 0;

async function newBooking(serviceId, availabilityId) {
  const booking = await lockSlot({
    availabilityId,
    serviceId,
    variantId: null,
    userId: null,
    ipAddress: `10.67.0.${++ipCounter}`,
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
      `SELECT id, status, payment_method, checkout_url, xendit_invoice_id, xendit_payment_request_id
       FROM payments WHERE booking_id = $1 ORDER BY created_at, id`,
      [bookingId],
    )
  ).rows;

const bookingState = async (id) =>
  (await pool.query(`SELECT booking_status FROM bookings WHERE id = $1`, [id]))
    .rows[0];

const emails = (bookingId) =>
  email.sentFor.filter((id) => id === bookingId).length;

const liveAtXendit = (paymentIds) =>
  paymentIds.reduce(
    (count, id) =>
      count +
      (xendit.invoices[id] || []).filter((i) => i.status === 'PENDING').length +
      (xendit.requests[id] || []).filter((r) => r.status === 'REQUIRES_ACTION')
        .length,
    0,
  );

const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` (${detail})` : ''}`,
  );
};

(async () => {
  const service = await pool.query(
    `INSERT INTO services (name, price, down_payment_amount) VALUES ('invoice checkout test', 1000, 300) RETURNING id`,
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
  let state;
  let invoicesBefore;
  let expiresBefore;

  // pressing invoice twice gives the same link and never cancels the booking
  b = await newBooking(serviceId, availabilityId);
  res = await pressInvoice(b);
  rows = await rowsOf(b);
  check(
    'IV1 first press: answers the invoice url and the payment id',
    res.code === 200 &&
      res.body.success === true &&
      res.body.invoiceUrl === `https://checkout.test/${xendit.invoiceCalls}` &&
      res.body.paymentId === rows[0].id,
    `answered ${res.code}`,
  );
  check(
    'IV1 and the row holds the invoice method, the invoice id and the url',
    rows.length === 1 &&
      rows[0].payment_method === 'invoice' &&
      rows[0].xendit_invoice_id === `inv_test_${xendit.invoiceCalls}` &&
      rows[0].checkout_url === res.body.invoiceUrl,
    JSON.stringify(rows[0]),
  );
  const firstUrl = res.body.invoiceUrl;
  const firstId = res.body.paymentId;

  invoicesBefore = xendit.invoiceCalls;
  expiresBefore = xendit.expireCalls.length;
  again = await pressInvoice(b);
  rows = await rowsOf(b);
  state = await bookingState(b);
  check(
    'IV1 second press: answers the same url marked reused',
    again.code === 200 &&
      again.body.reused === true &&
      again.body.invoiceUrl === firstUrl &&
      again.body.paymentId === firstId,
    `answered ${again.code}`,
  );
  check(
    'IV1 and no second payment or invoice is created',
    rows.length === 1 && xendit.invoiceCalls === invoicesBefore,
    `${rows.length} payment rows`,
  );
  check(
    'IV1 and the invoice is not expired, the booking stays held and unpaid',
    xendit.expireCalls.length === expiresBefore &&
      state.booking_status === 'locked' &&
      rows[0].status === 'unpaid',
    `${xendit.expireCalls.length - expiresBefore} expire calls, status ${state.booking_status}`,
  );

  // a live e-wallet checkout is refused with a way back
  b = await newBooking(serviceId, availabilityId);
  const liveId = await insertPayment(b, {
    method: 'gcash',
    url: 'https://ewallet.test/live',
  });
  xendit.requests[liveId] = [{ id: 'pr_live', status: 'REQUIRES_ACTION' }];
  invoicesBefore = xendit.invoiceCalls;
  res = await pressInvoice(b);
  rows = await rowsOf(b);
  check(
    'IV1 gcash live then invoice: answers 409 with the open checkout to continue',
    res.code === 409 &&
      res.body.reason === 'continue' &&
      res.body.continueUrl === 'https://ewallet.test/live' &&
      res.body.paymentId === liveId &&
      /GCash/.test(res.body.message),
    `answered ${res.code}`,
  );
  check(
    'IV1 and no invoice or second payment is created',
    rows.length === 1 && xendit.invoiceCalls === invoicesBefore,
    `${rows.length} payment rows`,
  );

  // an e-wallet payment that succeeded meanwhile confirms the booking
  b = await newBooking(serviceId, availabilityId);
  const paidId = await insertPayment(b, {
    method: 'gcash',
    url: 'https://ewallet.test/paid',
  });
  xendit.requests[paidId] = [{ id: 'pr_paid', status: 'SUCCEEDED' }];
  invoicesBefore = xendit.invoiceCalls;
  res = await pressInvoice(b);
  rows = await rowsOf(b);
  state = await bookingState(b);
  check(
    'IV1 gcash paid meanwhile: answers paid with the gcash payment id',
    res.code === 200 && res.body.paid === true && res.body.paymentId === paidId,
    `answered ${res.code}`,
  );
  check(
    'IV1 and the booking is confirmed with one email and no invoice',
    state.booking_status === 'confirmed' &&
      emails(b) === 1 &&
      xendit.invoiceCalls === invoicesBefore,
    `status ${state.booking_status}, ${emails(b)} emails`,
  );
  check(
    'IV1 and the request id is stored with no second payment',
    rows.length === 1 && rows[0].xendit_payment_request_id === 'pr_paid',
    `${rows.length} rows`,
  );

  // a dead e-wallet checkout is replaced by a new invoice
  b = await newBooking(serviceId, availabilityId);
  const deadId = await insertPayment(b, {
    method: 'gcash',
    url: 'https://ewallet.test/dead',
  });
  xendit.requests[deadId] = [{ id: 'pr_dead', status: 'EXPIRED' }];
  invoicesBefore = xendit.invoiceCalls;
  res = await pressInvoice(b);
  rows = await rowsOf(b);
  check(
    'IV1 gcash dead then invoice: answers a new invoice url',
    res.code === 200 &&
      !!res.body.invoiceUrl &&
      res.body.paymentId !== deadId &&
      xendit.invoiceCalls === invoicesBefore + 1,
    `answered ${res.code}`,
  );
  check(
    'IV1 and the dead payment is marked failed next to the new invoice payment',
    rows.length === 2 &&
      rows[0].status === 'failed' &&
      rows[1].payment_method === 'invoice' &&
      rows[1].status === 'unpaid',
    rows.map((r) => `${r.payment_method}:${r.status}`).join(' '),
  );

  // a payment still being created by another request is not duplicated
  b = await newBooking(serviceId, availabilityId);
  await insertPayment(b, { method: 'invoice' });
  invoicesBefore = xendit.invoiceCalls;
  res = await pressInvoice(b);
  rows = await rowsOf(b);
  check(
    'IV1 payment still starting: answers 409 starting and creates nothing',
    res.code === 409 &&
      res.body.reason === 'starting' &&
      rows.length === 1 &&
      xendit.invoiceCalls === invoicesBefore,
    `answered ${res.code}`,
  );

  // after the payment window a new attempt is refused
  b = await newBooking(serviceId, availabilityId);
  await insertPayment(b, {
    method: 'invoice',
    url: 'https://checkout.test/old',
    ageMinutes: 15,
  });
  invoicesBefore = xendit.invoiceCalls;
  res = await pressInvoice(b);
  rows = await rowsOf(b);
  check(
    'IV1 after the window: answers 409 ended and creates nothing',
    res.code === 409 &&
      res.body.reason === 'ended' &&
      /window has ended/.test(res.body.message) &&
      rows.length === 1 &&
      xendit.invoiceCalls === invoicesBefore,
    `answered ${res.code}`,
  );

  // a failing xendit marks the attempt failed and the customer can try again
  b = await newBooking(serviceId, availabilityId);
  xendit.failNextInvoice = true;
  res = await pressInvoice(b);
  rows = await rowsOf(b);
  check(
    'IV1 xendit failure: answers 500 without the internal error text',
    res.code === 500 &&
      res.body.success === false &&
      !/boom/.test(JSON.stringify(res.body)),
    `answered ${res.code}`,
  );
  check(
    'IV1 and the attempt is marked failed',
    rows.length === 1 && rows[0].status === 'failed',
    rows.map((r) => r.status).join(' '),
  );
  again = await pressInvoice(b);
  rows = await rowsOf(b);
  check(
    'IV1 and a retry creates a new invoice',
    again.code === 200 &&
      !!again.body.invoiceUrl &&
      rows.length === 2 &&
      rows[0].status === 'failed' &&
      rows[1].status === 'unpaid',
    rows.map((r) => r.status).join(' '),
  );

  // the lock: many invoice presses at once create one invoice
  b = await newBooking(serviceId, availabilityId);
  invoicesBefore = xendit.invoiceCalls;
  xendit.createDelayMs = 150;
  const storm = await Promise.all(
    Array.from({ length: 20 }, () => pressInvoice(b)),
  );
  xendit.createDelayMs = 0;
  rows = await rowsOf(b);
  const created = storm.filter((r) => r.code === 200 && !r.body.reused);
  const refused = storm.filter((r) => r.code === 409);
  const reused = storm.filter((r) => r.code === 200 && r.body.reused);
  check(
    'IV1 lock: 20 presses at once create one payment row and one invoice',
    rows.length === 1 && xendit.invoiceCalls === invoicesBefore + 1,
    `${rows.length} payment rows, ${xendit.invoiceCalls - invoicesBefore} invoices`,
  );
  check(
    'IV1 and exactly one press is answered as the new invoice, the rest wait or reuse it',
    created.length === 1 &&
      created.length + refused.length + reused.length === 20 &&
      refused.every((r) => r.body.reason === 'starting'),
    `${created.length} created, ${reused.length} reused, ${refused.length} refused`,
  );
  check(
    'IV1 and no press fails with an error',
    storm.every((r) => r.code === 200 || r.code === 409),
    storm.map((r) => r.code).join(','),
  );

  // invoice and gcash pressed at once never leave two live payments
  b = await newBooking(serviceId, availabilityId);
  xendit.createDelayMs = 100;
  const mixed = await Promise.all([
    ...Array.from({ length: 10 }, () => pressInvoice(b)),
    ...Array.from({ length: 10 }, () => pressEwallet(b, 'gcash')),
  ]);
  xendit.createDelayMs = 0;
  rows = await rowsOf(b);
  const open = rows.filter((r) => r.status !== 'failed');
  check(
    'IV1 mixed race: one open payment row and one live payment at xendit',
    open.length === 1 && liveAtXendit(rows.map((r) => r.id)) === 1,
    `${open.length} open rows, ${liveAtXendit(rows.map((r) => r.id))} live at xendit, ${rows.map((r) => `${r.payment_method}:${r.status}`).join(' ')}`,
  );
  check(
    'IV1 and no press fails with an error',
    mixed.every((r) => r.code === 200 || r.code === 409),
    mixed.map((r) => r.code).join(','),
  );

  // request validation
  b = await newBooking(serviceId, availabilityId);
  res = await pressInvoice(undefined, { bookingId: undefined });
  check('IV1 a missing booking id answers 400', res.code === 400);
  res = await pressInvoice(b, { bookingToken: 'not-a-token' });
  check('IV1 a bad booking token answers 403', res.code === 403);
  res = await pressInvoice('00000000-0000-0000-0000-000000000000');
  check('IV1 an unknown booking answers 404', res.code === 404);
  await pool.query(
    `UPDATE bookings SET booking_status = 'confirmed' WHERE id = $1`,
    [b],
  );
  res = await pressInvoice(b);
  rows = await rowsOf(b);
  check(
    'IV1 a booking that is not held answers 404 and creates nothing',
    res.code === 404 && rows.length === 0,
    `answered ${res.code}`,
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
