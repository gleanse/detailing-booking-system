// INVOICE REUSE
// pressing pay twice gives the same checkout, one payment row and an unchanged hold
// a press after the payment window is refused, and a payment row with no invoice url blocks only while it is still starting
// runs the real invoice handler against the test database, email, redis and xendit are stubs
process.env.APP_URL = 'http://localhost';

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
const {
  createPayment,
} = require('../../src/features/payments/invoice/queries');
const {
  createInvoice,
} = require('../../src/features/payments/invoice/controller');
const {
  signBookingToken,
} = require('../../src/features/bookings/booking-token');
const { bookingMaker, createSlot } = require('../helpers/booking-fixtures');
const { fakeRes } = require('../helpers/fake-res');
const { xendit } = require('../helpers/xendit-stub');

const press = async (bookingId) => {
  const res = fakeRes();
  await createInvoice(
    { body: { bookingId, bookingToken: signBookingToken(bookingId) } },
    res,
  );
  return res;
};

const holdOf = async (bookingId) =>
  (
    await pool.query(
      `SELECT expires_at::text AS hold FROM bookings WHERE id = $1`,
      [bookingId],
    )
  ).rows[0].hold;

const paymentsOf = async (bookingId) =>
  (
    await pool.query(
      `SELECT id, checkout_url, xendit_invoice_id FROM payments WHERE booking_id = $1 ORDER BY created_at`,
      [bookingId],
    )
  ).rows;

let slot;
let hold;

beforeAll(async () => {
  slot = await createSlot({
    name: 'pay reuse test',
    price: 100,
    downPayment: 50,
    capacity: 20,
  });
  hold = bookingMaker(slot, '10.9.9');
});

afterAll(async () => {
  await slot.cleanup();
  await pool.end();
});

describe('pressing pay twice', () => {
  let first;
  let firstRows;
  let holdAfterFirst;
  let extended;

  let second;
  let secondRows;
  let callsAfterSecond;
  let holdAfterSecond;

  let late;
  let lateRows;
  let callsAfterLate;
  let holdAfterLate;

  beforeAll(async () => {
    const { id } = await hold();

    first = await press(id);
    holdAfterFirst = await holdOf(id);
    extended = (
      await pool.query(
        `SELECT expires_at > NOW() + INTERVAL '15 minutes' AS extended FROM bookings WHERE id = $1`,
        [id],
      )
    ).rows[0].extended;
    firstRows = await paymentsOf(id);

    second = await press(id);
    secondRows = await paymentsOf(id);
    callsAfterSecond = xendit.invoiceCalls;
    holdAfterSecond = await holdOf(id);

    await pool.query(
      `UPDATE payments SET created_at = NOW() - INTERVAL '15 minutes' WHERE booking_id = $1`,
      [id],
    );
    late = await press(id);
    lateRows = await paymentsOf(id);
    callsAfterLate = xendit.invoiceCalls;
    holdAfterLate = await holdOf(id);
  });

  describe('the first press', () => {
    it('answers 200 with a checkout link and the payment id', () => {
      expect(first.code).toBe(200);
      expect(first.body.invoiceUrl).toBe('https://checkout.test/1');
      expect(first.body.paymentId).toBe(firstRows[0].id);
    });

    it('saves the invoice url and invoice id', () => {
      expect(firstRows[0].checkout_url).toBe('https://checkout.test/1');
      expect(firstRows[0].xendit_invoice_id).toBe('inv_test_1');
    });

    it('extends the hold to 16 minutes', () => {
      expect(extended).toBe(true);
    });
  });

  describe('the second press', () => {
    it('returns the same checkout link', () => {
      expect(second.code).toBe(200);
      expect(second.body.invoiceUrl).toBe(first.body.invoiceUrl);
      expect(second.body.paymentId).toBe(first.body.paymentId);
      expect(second.body.reused).toBe(true);
    });

    it('creates no invoice and no payment row', () => {
      expect(callsAfterSecond).toBe(1);
      expect(secondRows).toHaveLength(1);
    });

    it('leaves the hold unchanged', () => {
      expect(holdAfterSecond).toBe(holdAfterFirst);
    });
  });

  describe('a press after the payment window', () => {
    it('is refused with 409', () => {
      expect(late.code).toBe(409);
      expect(late.body.success).toBe(false);
    });

    it('creates nothing and leaves the hold unchanged', () => {
      expect(callsAfterLate).toBe(1);
      expect(lateRows).toHaveLength(1);
      expect(holdAfterLate).toBe(holdAfterFirst);
    });
  });
});

describe('a payment row with no invoice url', () => {
  let fresh;
  let freshRows;
  let callsAfterFresh;
  let retry;
  let retryRows;

  beforeAll(async () => {
    const { id } = await hold();
    await createPayment({ bookingId: id, amount: 100, amountPaid: 50 });

    fresh = await press(id);
    freshRows = await paymentsOf(id);
    callsAfterFresh = xendit.invoiceCalls;

    await pool.query(
      `UPDATE payments SET created_at = NOW() - INTERVAL '1 minute' WHERE booking_id = $1`,
      [id],
    );
    retry = await press(id);
    retryRows = await paymentsOf(id);
  });

  it('answers 409 and creates nothing while it is still starting', () => {
    expect(fresh.code).toBe(409);
    expect(freshRows).toHaveLength(1);
    expect(callsAfterFresh).toBe(1);
  });

  it('creates a new invoice on a retry after a failed attempt', () => {
    expect(retry.code).toBe(200);
    expect(retry.body.invoiceUrl).toBe('https://checkout.test/2');
    expect(retry.body.reused).toBeFalsy();
  });

  it('saves the retry invoice url on the new payment row', () => {
    expect(retryRows).toHaveLength(2);
    expect(
      retryRows.filter((r) => r.checkout_url === 'https://checkout.test/2'),
    ).toHaveLength(1);
  });
});
