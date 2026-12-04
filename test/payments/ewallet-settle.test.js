// E-WALLET SETTLE
// reconcile and cancel settle e-wallet payments with xendit, a live checkout is never released
// runs the real cron reconcile job and the real release handler against the test database, email, redis and xendit are stubs
jest.mock(
  '../../src/shared/utils/email',
  () => require('../helpers/email-stub').emailModule,
);
jest.mock(
  '../../src/config/redis',
  () => require('../helpers/redis-strike-stub').redisModule,
);
jest.mock(
  '../../src/config/xendit',
  () => require('../helpers/xendit-stub').xenditModule,
);

const pool = require('../../src/config/database');
const { lockSlot } = require('../../src/features/bookings/queries');
const {
  releaseBookingSlot,
} = require('../../src/features/bookings/controller');
const {
  signBookingToken,
} = require('../../src/features/bookings/booking-token');
const { reconcileBookings } = require('../../src/shared/utils/cron');
const { fakeRes } = require('../helpers/fake-res');
const { xendit } = require('../helpers/xendit-stub');
const { emailsSentFor } = require('../helpers/email-stub');
const { strikesFor } = require('../helpers/redis-strike-stub');

const release = (bookingId) => {
  const res = fakeRes();
  return releaseBookingSlot(
    { body: { bookingId, bookingToken: signBookingToken(bookingId) } },
    res,
  ).then(() => res);
};

let ipCounter = 0;
let serviceId;
let availabilityId;

// each payment is { method, status }, the status defaults to unpaid
async function newBooking(payments, pastHold) {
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

const statusOf = async (id) =>
  (await pool.query(`SELECT booking_status FROM bookings WHERE id = $1`, [id]))
    .rows[0].booking_status;

const paymentRow = async (id) =>
  (
    await pool.query(
      `SELECT payment_method, xendit_invoice_id, xendit_payment_request_id FROM payments WHERE id = $1`,
      [id],
    )
  ).rows[0];

const expired = (invoiceId) => xendit.expireCalls.includes(invoiceId);

const gcash = { method: 'gcash' };
const invoice = { method: 'invoice' };

beforeAll(async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});

  const service = await pool.query(
    `INSERT INTO services (name, price, down_payment_amount) VALUES ('ewallet settle test', 1, 1) RETURNING id`,
  );
  serviceId = service.rows[0].id;
  const slot = await pool.query(
    `INSERT INTO availability (service_id, date, capacity, is_open)
     VALUES ($1, CURRENT_DATE + 1, 40, true) RETURNING id`,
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

describe('reconcile with a succeeded e-wallet payment', () => {
  let t;
  let status;
  let row;
  let emailsAfterFirstRun;
  let strikesAfterFirstRun;
  let emailsAfterSecondRun;

  beforeAll(async () => {
    t = await newBooking([gcash], true);
    xendit.requests[t.paymentIds[0]] = [{ id: 'pr_paid', status: 'SUCCEEDED' }];
    await reconcileBookings();
    status = await statusOf(t.bookingId);
    row = await paymentRow(t.paymentIds[0]);
    emailsAfterFirstRun = emailsSentFor(t.bookingId);
    strikesAfterFirstRun = strikesFor(t.ip);

    await reconcileBookings();
    emailsAfterSecondRun = emailsSentFor(t.bookingId);
  });

  it('confirms the booking', () => {
    expect(status).toBe('confirmed');
  });

  it('sends one email with no strike', () => {
    expect(emailsAfterFirstRun).toBe(1);
    expect(strikesAfterFirstRun).toBe(0);
  });

  it('stores the request id, not an invoice id', () => {
    expect(row.xendit_payment_request_id).toBe('pr_paid');
    expect(row.xendit_invoice_id).toBeNull();
  });

  it('sends no second email when it runs again', () => {
    expect(emailsAfterSecondRun).toBe(1);
  });
});

describe('reconcile with a checkout that is still open', () => {
  it('keeps a requires-action payment locked with no strike', async () => {
    const t = await newBooking([gcash], true);
    xendit.requests[t.paymentIds[0]] = [
      { id: 'pr_live', status: 'REQUIRES_ACTION' },
    ];
    await reconcileBookings();

    expect(await statusOf(t.bookingId)).toBe('locked');
    expect(strikesFor(t.ip)).toBe(0);
  });
});

describe('reconcile with a status it does not know', () => {
  it('keeps the booking locked', async () => {
    const t = await newBooking([gcash], true);
    xendit.requests[t.paymentIds[0]] = [
      { id: 'pr_new', status: 'SOMETHING_NEW' },
    ];
    await reconcileBookings();

    expect(await statusOf(t.bookingId)).toBe('locked');
  });
});

describe('reconcile with a dead checkout', () => {
  it.each([
    ['expired', 'EXPIRED'],
    ['canceled', 'CANCELED'],
    ['failed', 'FAILED'],
  ])(
    'frees the booking with one strike when the e-wallet payment is %s',
    async (_, dead) => {
      const t = await newBooking([gcash], true);
      xendit.requests[t.paymentIds[0]] = [{ id: `pr_${dead}`, status: dead }];
      await reconcileBookings();

      expect(await statusOf(t.bookingId)).toBe('expired');
      expect(strikesFor(t.ip)).toBe(1);
    },
  );
});

describe('reconcile with no request at xendit', () => {
  it('frees the booking with no strike', async () => {
    const t = await newBooking([gcash], true);
    xendit.requests[t.paymentIds[0]] = [];
    await reconcileBookings();

    expect(await statusOf(t.bookingId)).toBe('expired');
    expect(strikesFor(t.ip)).toBe(0);
  });
});

describe('reconcile with an unreachable xendit', () => {
  it('keeps the booking locked across runs', async () => {
    const t = await newBooking([gcash], true);
    xendit.requests[t.paymentIds[0]] = 'throw';
    await reconcileBookings();
    await reconcileBookings();

    expect(await statusOf(t.bookingId)).toBe('locked');
    expect(strikesFor(t.ip)).toBe(0);
  });
});

describe('reconcile with a payment marked failed that was paid anyway', () => {
  it('still confirms the booking', async () => {
    const t = await newBooking([{ method: 'gcash', status: 'failed' }], true);
    xendit.requests[t.paymentIds[0]] = [{ id: 'pr_late', status: 'SUCCEEDED' }];
    await reconcileBookings();

    expect(await statusOf(t.bookingId)).toBe('confirmed');
  });
});

describe('reconcile with an expired invoice next to an e-wallet payment', () => {
  it('keeps the booking locked while the e-wallet payment is live', async () => {
    const t = await newBooking([invoice, gcash], true);
    xendit.invoices[t.paymentIds[0]] = [{ id: 'inv_old', status: 'EXPIRED' }];
    xendit.requests[t.paymentIds[1]] = [
      { id: 'pr_open', status: 'ACCEPTING_PAYMENTS' },
    ];
    await reconcileBookings();

    expect(await statusOf(t.bookingId)).toBe('locked');
  });

  it('frees the booking when the e-wallet payment is dead', async () => {
    const t = await newBooking([invoice, gcash], true);
    xendit.invoices[t.paymentIds[0]] = [{ id: 'inv_old2', status: 'EXPIRED' }];
    xendit.requests[t.paymentIds[1]] = [{ id: 'pr_gone', status: 'EXPIRED' }];
    await reconcileBookings();

    expect(await statusOf(t.bookingId)).toBe('expired');
  });
});

describe('cancel with a live e-wallet checkout', () => {
  let t;
  let res;
  let status;

  beforeAll(async () => {
    t = await newBooking([gcash], false);
    xendit.requests[t.paymentIds[0]] = [
      { id: 'pr_c1', status: 'REQUIRES_ACTION' },
    ];
    res = await release(t.bookingId);
    status = await statusOf(t.bookingId);
  });

  it('answers 409 payment started', () => {
    expect(res.code).toBe(409);
    expect(res.body.paymentStarted).toBe(true);
  });

  it('keeps the booking locked with no strike', () => {
    expect(status).toBe('locked');
    expect(strikesFor(t.ip)).toBe(0);
  });
});

describe('cancel with a succeeded e-wallet payment', () => {
  let t;
  let res;
  let status;
  let row;

  beforeAll(async () => {
    t = await newBooking([gcash], false);
    xendit.requests[t.paymentIds[0]] = [{ id: 'pr_c2', status: 'SUCCEEDED' }];
    res = await release(t.bookingId);
    status = await statusOf(t.bookingId);
    row = await paymentRow(t.paymentIds[0]);
  });

  it('answers confirmed with the payment id', () => {
    expect(res.code).toBe(200);
    expect(res.body.confirmed).toBe(true);
    expect(res.body.paymentId).toBe(t.paymentIds[0]);
  });

  it('confirms the booking with one email and no strike', () => {
    expect(status).toBe('confirmed');
    expect(emailsSentFor(t.bookingId)).toBe(1);
    expect(strikesFor(t.ip)).toBe(0);
  });

  it('stores the request id', () => {
    expect(row.xendit_payment_request_id).toBe('pr_c2');
  });
});

describe('cancel with a dead e-wallet checkout', () => {
  it('releases the booking with one strike for a canceled payment', async () => {
    const t = await newBooking([gcash], false);
    xendit.requests[t.paymentIds[0]] = [{ id: 'pr_c3', status: 'CANCELED' }];
    const res = await release(t.bookingId);

    expect(res.code).toBe(200);
    expect(await statusOf(t.bookingId)).toBe('expired');
    expect(strikesFor(t.ip)).toBe(1);
  });
});

describe('cancel with no request at xendit', () => {
  it('releases the booking', async () => {
    const t = await newBooking([gcash], false);
    xendit.requests[t.paymentIds[0]] = [];
    const res = await release(t.bookingId);

    expect(res.code).toBe(200);
    expect(await statusOf(t.bookingId)).toBe('expired');
  });
});

describe('cancel with an unreachable xendit', () => {
  it('answers 409 and keeps the booking locked', async () => {
    const t = await newBooking([gcash], false);
    xendit.requests[t.paymentIds[0]] = 'throw';
    const res = await release(t.bookingId);

    expect(res.code).toBe(409);
    expect(await statusOf(t.bookingId)).toBe('locked');
    expect(strikesFor(t.ip)).toBe(0);
  });
});

describe('cancel with an invoice next to an e-wallet payment', () => {
  it('expires the pending invoice and releases the booking', async () => {
    const t = await newBooking([invoice, gcash], false);
    xendit.invoices[t.paymentIds[0]] = [{ id: 'inv_m1', status: 'PENDING' }];
    xendit.requests[t.paymentIds[1]] = [{ id: 'pr_m1', status: 'EXPIRED' }];
    const res = await release(t.bookingId);

    expect(expired('inv_m1')).toBe(true);
    expect(res.code).toBe(200);
    expect(await statusOf(t.bookingId)).toBe('expired');
  });

  it('keeps the booking locked when a dead invoice sits next to a live e-wallet payment', async () => {
    const t = await newBooking([invoice, gcash], false);
    xendit.invoices[t.paymentIds[0]] = [{ id: 'inv_m2', status: 'EXPIRED' }];
    xendit.requests[t.paymentIds[1]] = [
      { id: 'pr_m2', status: 'REQUIRES_ACTION' },
    ];
    const res = await release(t.bookingId);

    expect(res.code).toBe(409);
    expect(await statusOf(t.bookingId)).toBe('locked');
    expect(expired('inv_m2')).toBe(false);
  });
});
