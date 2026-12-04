// INVOICE CHECKOUT
// pressing pay by invoice follows the shared payment rule, it reuses a live checkout, refuses a conflicting one and never leaves two live payments
// runs the real invoice and e-wallet handlers against the test database, email, redis and xendit are stubs
jest.mock(
  '../../src/shared/utils/email',
  () => require('../helpers/email-stub').emailModule,
);
jest.mock(
  '../../src/config/redis',
  () => require('../helpers/redis-stub').redisModule,
);
jest.mock(
  '../../src/config/xendit',
  () => require('../helpers/xendit-stub').xenditModule,
);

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
const { fakeRes } = require('../helpers/fake-res');
const { xendit } = require('../helpers/xendit-stub');
const { emailsSentFor } = require('../helpers/email-stub');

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
let serviceId;
let availabilityId;

async function newBooking() {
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

const liveAtXendit = (paymentIds) =>
  paymentIds.reduce(
    (count, id) =>
      count +
      (xendit.invoices[id] || []).filter((i) => i.status === 'PENDING').length +
      (xendit.requests[id] || []).filter((r) => r.status === 'REQUIRES_ACTION')
        .length,
    0,
  );

beforeAll(async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});

  const service = await pool.query(
    `INSERT INTO services (name, price, down_payment_amount) VALUES ('invoice checkout test', 1000, 300) RETURNING id`,
  );
  serviceId = service.rows[0].id;
  const slot = await pool.query(
    `INSERT INTO availability (service_id, date, capacity, is_open)
     VALUES ($1, CURRENT_DATE + 1, 60, true) RETURNING id`,
    [serviceId],
  );
  availabilityId = slot.rows[0].id;
});

afterAll(async () => {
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
  await pool.end();
});

describe('pressing invoice twice', () => {
  let first;
  let firstRows;
  let invoiceCallsAfterFirst;
  let second;
  let secondRows;
  let invoicesBeforeSecond;
  let expiresBeforeSecond;
  let state;

  beforeAll(async () => {
    const b = await newBooking();
    first = await pressInvoice(b);
    firstRows = await rowsOf(b);
    invoiceCallsAfterFirst = xendit.invoiceCalls;

    invoicesBeforeSecond = xendit.invoiceCalls;
    expiresBeforeSecond = xendit.expireCalls.length;
    second = await pressInvoice(b);
    secondRows = await rowsOf(b);
    state = await bookingState(b);
  });

  it('answers the invoice url and the payment id on the first press', () => {
    expect(first.code).toBe(200);
    expect(first.body.success).toBe(true);
    expect(first.body.invoiceUrl).toBe(
      `https://checkout.test/${invoiceCallsAfterFirst}`,
    );
    expect(first.body.paymentId).toBe(firstRows[0].id);
  });

  it('stores the invoice method, the invoice id and the url on the row', () => {
    expect(firstRows).toHaveLength(1);
    expect(firstRows[0].payment_method).toBe('invoice');
    expect(firstRows[0].xendit_invoice_id).toBe(
      `inv_test_${invoiceCallsAfterFirst}`,
    );
    expect(firstRows[0].checkout_url).toBe(first.body.invoiceUrl);
  });

  it('answers the same url marked reused on the second press', () => {
    expect(second.code).toBe(200);
    expect(second.body.reused).toBe(true);
    expect(second.body.invoiceUrl).toBe(first.body.invoiceUrl);
    expect(second.body.paymentId).toBe(first.body.paymentId);
  });

  it('creates no second payment or invoice on the second press', () => {
    expect(secondRows).toHaveLength(1);
    expect(xendit.invoiceCalls).toBe(invoicesBeforeSecond);
  });

  it('does not expire the invoice and keeps the booking held and unpaid', () => {
    expect(xendit.expireCalls).toHaveLength(expiresBeforeSecond);
    expect(state.booking_status).toBe('locked');
    expect(secondRows[0].status).toBe('unpaid');
  });
});

describe('pressing invoice while a gcash checkout is live', () => {
  let res;
  let rows;
  let liveId;
  let invoicesBefore;

  beforeAll(async () => {
    const b = await newBooking();
    liveId = await insertPayment(b, {
      method: 'gcash',
      url: 'https://ewallet.test/live',
    });
    xendit.requests[liveId] = [{ id: 'pr_live', status: 'REQUIRES_ACTION' }];
    invoicesBefore = xendit.invoiceCalls;
    res = await pressInvoice(b);
    rows = await rowsOf(b);
  });

  it('answers 409 with the open checkout to continue', () => {
    expect(res.code).toBe(409);
    expect(res.body.reason).toBe('continue');
    expect(res.body.continueUrl).toBe('https://ewallet.test/live');
    expect(res.body.paymentId).toBe(liveId);
    expect(res.body.message).toMatch(/GCash/);
  });

  it('creates no invoice or second payment', () => {
    expect(rows).toHaveLength(1);
    expect(xendit.invoiceCalls).toBe(invoicesBefore);
  });
});

describe('pressing invoice after a gcash payment succeeded meanwhile', () => {
  let b;
  let res;
  let rows;
  let state;
  let paidId;
  let invoicesBefore;

  beforeAll(async () => {
    b = await newBooking();
    paidId = await insertPayment(b, {
      method: 'gcash',
      url: 'https://ewallet.test/paid',
    });
    xendit.requests[paidId] = [{ id: 'pr_paid', status: 'SUCCEEDED' }];
    invoicesBefore = xendit.invoiceCalls;
    res = await pressInvoice(b);
    rows = await rowsOf(b);
    state = await bookingState(b);
  });

  it('answers paid with the gcash payment id', () => {
    expect(res.code).toBe(200);
    expect(res.body.paid).toBe(true);
    expect(res.body.paymentId).toBe(paidId);
  });

  it('confirms the booking with one email and no invoice', () => {
    expect(state.booking_status).toBe('confirmed');
    expect(emailsSentFor(b)).toBe(1);
    expect(xendit.invoiceCalls).toBe(invoicesBefore);
  });

  it('stores the request id with no second payment', () => {
    expect(rows).toHaveLength(1);
    expect(rows[0].xendit_payment_request_id).toBe('pr_paid');
  });
});

describe('pressing invoice after a gcash checkout died', () => {
  let res;
  let rows;
  let deadId;
  let invoicesBefore;

  beforeAll(async () => {
    const b = await newBooking();
    deadId = await insertPayment(b, {
      method: 'gcash',
      url: 'https://ewallet.test/dead',
    });
    xendit.requests[deadId] = [{ id: 'pr_dead', status: 'EXPIRED' }];
    invoicesBefore = xendit.invoiceCalls;
    res = await pressInvoice(b);
    rows = await rowsOf(b);
  });

  it('answers a new invoice url', () => {
    expect(res.code).toBe(200);
    expect(res.body.invoiceUrl).toBeTruthy();
    expect(res.body.paymentId).not.toBe(deadId);
    expect(xendit.invoiceCalls).toBe(invoicesBefore + 1);
  });

  it('marks the dead payment failed next to the new invoice payment', () => {
    expect(rows).toHaveLength(2);
    expect(rows[0].status).toBe('failed');
    expect(rows[1].payment_method).toBe('invoice');
    expect(rows[1].status).toBe('unpaid');
  });
});

describe('pressing invoice while another request is still creating the payment', () => {
  it('answers 409 starting and creates nothing', async () => {
    const b = await newBooking();
    await insertPayment(b, { method: 'invoice' });
    const invoicesBefore = xendit.invoiceCalls;
    const res = await pressInvoice(b);
    const rows = await rowsOf(b);

    expect(res.code).toBe(409);
    expect(res.body.reason).toBe('starting');
    expect(rows).toHaveLength(1);
    expect(xendit.invoiceCalls).toBe(invoicesBefore);
  });
});

describe('pressing invoice after the payment window', () => {
  it('answers 409 ended and creates nothing', async () => {
    const b = await newBooking();
    await insertPayment(b, {
      method: 'invoice',
      url: 'https://checkout.test/old',
      ageMinutes: 15,
    });
    const invoicesBefore = xendit.invoiceCalls;
    const res = await pressInvoice(b);
    const rows = await rowsOf(b);

    expect(res.code).toBe(409);
    expect(res.body.reason).toBe('ended');
    expect(res.body.message).toMatch(/window has ended/);
    expect(rows).toHaveLength(1);
    expect(xendit.invoiceCalls).toBe(invoicesBefore);
  });
});

describe('xendit failing to create the invoice', () => {
  let failed;
  let failedRows;
  let retry;
  let retryRows;

  beforeAll(async () => {
    const b = await newBooking();
    xendit.failNextInvoice = true;
    failed = await pressInvoice(b);
    failedRows = await rowsOf(b);
    retry = await pressInvoice(b);
    retryRows = await rowsOf(b);
  });

  it('answers 500 without the internal error text', () => {
    expect(failed.code).toBe(500);
    expect(failed.body.success).toBe(false);
    expect(JSON.stringify(failed.body)).not.toMatch(/boom/);
  });

  it('marks the attempt failed', () => {
    expect(failedRows).toHaveLength(1);
    expect(failedRows[0].status).toBe('failed');
  });

  it('creates a new invoice on a retry', () => {
    expect(retry.code).toBe(200);
    expect(retry.body.invoiceUrl).toBeTruthy();
    expect(retryRows).toHaveLength(2);
    expect(retryRows[0].status).toBe('failed');
    expect(retryRows[1].status).toBe('unpaid');
  });
});

describe('pressing invoice 20 times at once', () => {
  let storm;
  let rows;
  let invoicesBefore;

  beforeAll(async () => {
    const b = await newBooking();
    invoicesBefore = xendit.invoiceCalls;
    xendit.createDelayMs = 150;
    storm = await Promise.all(
      Array.from({ length: 20 }, () => pressInvoice(b)),
    );
    xendit.createDelayMs = 0;
    rows = await rowsOf(b);
  });

  it('creates one payment row and one invoice', () => {
    expect(rows).toHaveLength(1);
    expect(xendit.invoiceCalls).toBe(invoicesBefore + 1);
  });

  it('answers exactly one press as the new invoice, the rest wait or reuse it', () => {
    const created = storm.filter((r) => r.code === 200 && !r.body.reused);
    const refused = storm.filter((r) => r.code === 409);
    const reused = storm.filter((r) => r.code === 200 && r.body.reused);

    expect(created).toHaveLength(1);
    expect(created.length + refused.length + reused.length).toBe(20);
    expect(refused.every((r) => r.body.reason === 'starting')).toBe(true);
  });

  it('fails no press with an error', () => {
    expect(storm.every((r) => r.code === 200 || r.code === 409)).toBe(true);
  });
});

describe('pressing invoice and gcash at once', () => {
  let mixed;
  let rows;

  beforeAll(async () => {
    const b = await newBooking();
    xendit.createDelayMs = 100;
    mixed = await Promise.all([
      ...Array.from({ length: 10 }, () => pressInvoice(b)),
      ...Array.from({ length: 10 }, () => pressEwallet(b, 'gcash')),
    ]);
    xendit.createDelayMs = 0;
    rows = await rowsOf(b);
  });

  it('leaves one open payment row and one live payment at xendit', () => {
    const open = rows.filter((r) => r.status !== 'failed');

    expect(open).toHaveLength(1);
    expect(liveAtXendit(rows.map((r) => r.id))).toBe(1);
  });

  it('fails no press with an error', () => {
    expect(mixed.every((r) => r.code === 200 || r.code === 409)).toBe(true);
  });
});

describe('invoice request validation', () => {
  let missingId;
  let badToken;
  let unknownBooking;
  let notHeld;
  let notHeldRows;

  beforeAll(async () => {
    const b = await newBooking();
    missingId = await pressInvoice(undefined, { bookingId: undefined });
    badToken = await pressInvoice(b, { bookingToken: 'not-a-token' });
    unknownBooking = await pressInvoice('00000000-0000-0000-0000-000000000000');
    await pool.query(
      `UPDATE bookings SET booking_status = 'confirmed' WHERE id = $1`,
      [b],
    );
    notHeld = await pressInvoice(b);
    notHeldRows = await rowsOf(b);
  });

  it('answers 400 for a missing booking id', () => {
    expect(missingId.code).toBe(400);
  });

  it('answers 403 for a bad booking token', () => {
    expect(badToken.code).toBe(403);
  });

  it('answers 404 for an unknown booking', () => {
    expect(unknownBooking.code).toBe(404);
  });

  it('answers 404 and creates nothing for a booking that is not held', () => {
    expect(notHeld.code).toBe(404);
    expect(notHeldRows).toHaveLength(0);
  });
});
