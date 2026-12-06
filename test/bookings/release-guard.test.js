// RELEASE GUARD
// a booking with a started payment cannot be released, a booking without one still can
// runs the real release handler against the test database, email, redis and xendit are stubs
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
const {
  createPayment,
} = require('../../src/features/payments/invoice/queries');
const {
  releaseBookingSlot,
} = require('../../src/features/bookings/controller');
const {
  signBookingToken,
} = require('../../src/features/bookings/booking-token');
const { bookingMaker, createSlot } = require('../helpers/booking-fixtures');
const { fakeRes } = require('../helpers/fake-res');
const { strikesFor } = require('../helpers/redis-strike-stub');

const release = async (bookingId) => {
  const res = fakeRes();
  await releaseBookingSlot(
    { body: { bookingId, bookingToken: signBookingToken(bookingId) } },
    res,
  );
  return res;
};

let slot;
let hold;

async function newBooking(withPayment) {
  const { id, ip } = await hold();

  if (withPayment) {
    await createPayment({ bookingId: id, amount: 100, amountPaid: 100 });
  }

  return { bookingId: id, ip };
}

const statusOf = async (id) =>
  (await pool.query(`SELECT booking_status FROM bookings WHERE id = $1`, [id]))
    .rows[0].booking_status;

beforeAll(async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});

  slot = await createSlot({ name: 'release guard test', capacity: 10 });
  hold = bookingMaker(slot, '10.88.0');
});

afterAll(async () => {
  await slot.cleanup();
  await pool.end();
});

describe('releasing a booking with a started payment', () => {
  let t;
  let res;
  let status;

  beforeAll(async () => {
    t = await newBooking(true);
    res = await release(t.bookingId);
    status = await statusOf(t.bookingId);
  });

  it('answers 409 payment started', () => {
    expect(res.code).toBe(409);
    expect(res.body.paymentStarted).toBe(true);
  });

  it('keeps the booking locked', () => {
    expect(status).toBe('locked');
  });

  it('adds no strike', () => {
    expect(strikesFor(t.ip)).toBe(0);
  });
});

describe('releasing a booking without a payment', () => {
  let t;
  let res;
  let status;
  let strikesAfterRelease;
  let again;
  let strikesAfterAgain;

  beforeAll(async () => {
    t = await newBooking(false);
    res = await release(t.bookingId);
    status = await statusOf(t.bookingId);
    strikesAfterRelease = strikesFor(t.ip);

    again = await release(t.bookingId);
    strikesAfterAgain = strikesFor(t.ip);
  });

  it('releases the booking', () => {
    expect(res.code).toBe(200);
    expect(status).toBe('expired');
  });

  it('adds one strike and reports an abuse count of 1', () => {
    expect(strikesAfterRelease).toBe(1);
    expect(res.body.abuseCount).toBe(1);
  });

  it('answers 404 and adds no second strike when released again', () => {
    expect(again.code).toBe(404);
    expect(strikesAfterAgain).toBe(1);
  });
});
