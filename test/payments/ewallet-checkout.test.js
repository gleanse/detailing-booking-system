// E-WALLET CHECKOUT
// pressing gcash or maya creates one live payment, reuses or refuses what is already open, and the webhook confirms the booking
// runs the real create handler, the real payment attempt lock and the real webhook handler against the test database, email, redis and xendit are stubs
process.env.XENDIT_WEBHOOK_TOKEN = 'test-webhook-token';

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
  createEwalletPayment,
  handleEwalletWebhook,
} = require('../../src/features/payments/ewallet/controller');
const { fakeRes } = require('../helpers/fake-res');
const { xendit } = require('../helpers/xendit-stub');
const { emailsSentFor } = require('../helpers/email-stub');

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
let serviceId;
let availabilityId;
let warnSpy;

async function newBooking() {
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

beforeAll(async () => {
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});

  const service = await pool.query(
    `INSERT INTO services (name, price, down_payment_amount) VALUES ('ewallet checkout test', 1000, 300) RETURNING id`,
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

describe('one booking pressed through several e-wallet checkouts', () => {
  let first;
  let firstRows;
  let firstState;
  let firstCall;
  let createdAfterFirst;
  let createdBeforeFirst;
  let firstPaymentId;
  let firstUrl;

  let sameAgain;
  let sameAgainRows;
  let createdBeforeSame;

  let otherLive;
  let otherLiveRows;
  let createdBeforeOtherLive;

  let afterDead;
  let afterDeadRows;
  let createdBeforeAfterDead;

  beforeAll(async () => {
    const b = await newBooking();

    createdBeforeFirst = xendit.created.length;
    first = await press(b, 'gcash');
    firstRows = await rowsOf(b);
    firstState = await bookingState(b);
    createdAfterFirst = xendit.created.length;
    firstCall = xendit.created[createdBeforeFirst];
    firstPaymentId = firstRows[0].id;
    firstUrl = first.body.redirectUrl;

    createdBeforeSame = xendit.created.length;
    sameAgain = await press(b, 'gcash');
    sameAgainRows = await rowsOf(b);

    createdBeforeOtherLive = xendit.created.length;
    otherLive = await press(b, 'maya');
    otherLiveRows = await rowsOf(b);

    xendit.requests[firstPaymentId] = [{ id: 'pr_dead', status: 'CANCELED' }];
    createdBeforeAfterDead = xendit.created.length;
    afterDead = await press(b, 'maya');
    afterDeadRows = await rowsOf(b);
  });

  describe('the first press', () => {
    it('answers the redirect url and the payment id', () => {
      expect(first.code).toBe(200);
      expect(first.body.success).toBe(true);
      expect(first.body.redirectUrl).toBe(
        `https://ewallet.test/${createdAfterFirst}`,
      );
      expect(first.body.paymentId).toBe(firstRows[0].id);
    });

    it('stores the method, the amounts, the request id and the url on the payment row', () => {
      expect(firstRows).toHaveLength(1);
      expect(firstRows[0].payment_method).toBe('gcash');
      expect(Number(firstRows[0].amount)).toBe(1000);
      expect(Number(firstRows[0].amount_paid)).toBe(300);
      expect(Number(firstRows[0].remaining_balance)).toBe(700);
      expect(firstRows[0].xendit_payment_request_id).toBe(
        `pr_test_${createdAfterFirst}`,
      );
      expect(firstRows[0].checkout_url).toBe(first.body.redirectUrl);
    });

    it('asks xendit for the deposit on the gcash channel with the payment id as reference', () => {
      const props = firstCall.paymentMethod.ewallet.channelProperties;

      expect(createdAfterFirst).toBe(createdBeforeFirst + 1);
      expect(firstCall.amount).toBe(300);
      expect(firstCall.referenceId).toBe(firstRows[0].id);
      expect(firstCall.paymentMethod.ewallet.channelCode).toBe('GCASH');
      expect(
        props.successReturnUrl.endsWith(
          `/booking/success?external_id=${firstRows[0].id}`,
        ),
      ).toBe(true);
      expect(props.cancelReturnUrl.endsWith('/booking/failed')).toBe(true);
    });

    it('pushes the hold out past the payment window', () => {
      expect(firstState.held_long).toBe(true);
    });
  });

  describe('pressing the same method again', () => {
    it('answers the same url marked reused', () => {
      expect(sameAgain.code).toBe(200);
      expect(sameAgain.body.reused).toBe(true);
      expect(sameAgain.body.redirectUrl).toBe(firstUrl);
      expect(sameAgain.body.paymentId).toBe(firstPaymentId);
    });

    it('creates no second payment or xendit request', () => {
      expect(sameAgainRows).toHaveLength(1);
      expect(createdBeforeSame).toBe(createdBeforeOtherLive);
    });
  });

  describe('pressing another method while the first checkout is live', () => {
    it('answers 409 with the open checkout to continue', () => {
      expect(otherLive.code).toBe(409);
      expect(otherLive.body.continueUrl).toBe(firstUrl);
      expect(otherLive.body.paymentId).toBe(firstPaymentId);
      expect(otherLive.body.message).toMatch(/GCash/);
    });

    it('creates no second payment or xendit request', () => {
      expect(otherLiveRows).toHaveLength(1);
      expect(createdBeforeAfterDead).toBe(createdBeforeOtherLive);
    });
  });

  describe('pressing another method after the first checkout died', () => {
    it('answers a new url', () => {
      expect(afterDead.code).toBe(200);
      expect(afterDead.body.redirectUrl).not.toBe(firstUrl);
      expect(afterDead.body.paymentId).not.toBe(firstPaymentId);
    });

    it('marks the dead payment failed next to a new maya payment', () => {
      expect(afterDeadRows).toHaveLength(2);
      expect(afterDeadRows[0].status).toBe('failed');
      expect(afterDeadRows[1].status).toBe('unpaid');
      expect(afterDeadRows[1].payment_method).toBe('maya');
    });

    it('asks xendit on the maya channel', () => {
      const call = xendit.created[createdBeforeAfterDead];

      expect(xendit.created.length).toBe(createdBeforeAfterDead + 1);
      expect(call.paymentMethod.ewallet.channelCode).toBe('PAYMAYA');
      expect(
        call.paymentMethod.ewallet.channelProperties.cancelReturnUrl,
      ).toBeTruthy();
    });
  });
});

describe('pressing the same method after the checkout died', () => {
  it('starts a new payment instead of reusing the dead page', async () => {
    const b = await newBooking();
    const res = await press(b, 'gcash');
    xendit.requests[res.body.paymentId] = [{ id: 'pr_x', status: 'EXPIRED' }];
    const again = await press(b, 'gcash');
    const rows = await rowsOf(b);

    expect(again.code).toBe(200);
    expect(again.body.reused).not.toBe(true);
    expect(again.body.paymentId).not.toBe(res.body.paymentId);
    expect(rows).toHaveLength(2);
    expect(rows[0].status).toBe('failed');
  });
});

describe('pressing gcash while an invoice is open', () => {
  let res;
  let rows;

  beforeAll(async () => {
    const b = await newBooking();
    const invoiceId = await insertPayment(b, {
      method: 'invoice',
      url: 'https://checkout.test/inv',
    });
    xendit.invoices[invoiceId] = [{ id: 'inv_switch', status: 'PENDING' }];
    res = await press(b, 'gcash');
    rows = await rowsOf(b);
  });

  it('expires the pending invoice at xendit', () => {
    expect(xendit.expireCalls).toContain('inv_switch');
  });

  it('marks the invoice payment failed next to a new gcash payment', () => {
    expect(res.code).toBe(200);
    expect(rows).toHaveLength(2);
    expect(rows[0].status).toBe('failed');
    expect(rows[1].payment_method).toBe('gcash');
    expect(rows[1].status).toBe('unpaid');
  });
});

describe('pressing gcash after an invoice was paid meanwhile', () => {
  let b;
  let res;
  let rows;
  let state;
  let paidInvoiceId;
  let createdBefore;

  beforeAll(async () => {
    b = await newBooking();
    paidInvoiceId = await insertPayment(b, {
      method: 'invoice',
      url: 'https://checkout.test/paid',
    });
    xendit.invoices[paidInvoiceId] = [{ id: 'inv_paid', status: 'PAID' }];
    createdBefore = xendit.created.length;
    res = await press(b, 'gcash');
    rows = await rowsOf(b);
    state = await bookingState(b);
  });

  it('answers paid with the invoice payment id', () => {
    expect(res.code).toBe(200);
    expect(res.body.paid).toBe(true);
    expect(res.body.paymentId).toBe(paidInvoiceId);
  });

  it('confirms the booking with one email', () => {
    expect(state.booking_status).toBe('confirmed');
    expect(emailsSentFor(b)).toBe(1);
  });

  it('creates no new payment or xendit request', () => {
    expect(rows).toHaveLength(1);
    expect(xendit.created).toHaveLength(createdBefore);
  });
});

describe('pressing another method after an e-wallet payment succeeded meanwhile', () => {
  let b;
  let again;
  let rows;
  let state;

  beforeAll(async () => {
    b = await newBooking();
    const res = await press(b, 'gcash');
    xendit.requests[res.body.paymentId] = [
      { id: 'pr_s7', status: 'SUCCEEDED' },
    ];
    again = await press(b, 'maya');
    rows = await rowsOf(b);
    state = await bookingState(b);
  });

  it('answers paid and confirms the booking', () => {
    expect(again.code).toBe(200);
    expect(again.body.paid).toBe(true);
    expect(state.booking_status).toBe('confirmed');
    expect(emailsSentFor(b)).toBe(1);
  });

  it('stores the request id with no second payment', () => {
    expect(rows).toHaveLength(1);
    expect(rows[0].xendit_payment_request_id).toBe('pr_s7');
  });
});

describe('pressing gcash while another request is still creating the payment', () => {
  it('answers 409 and creates nothing', async () => {
    const b = await newBooking();
    await insertPayment(b, { method: 'gcash' });
    const createdBefore = xendit.created.length;
    const res = await press(b, 'gcash');
    const rows = await rowsOf(b);

    expect(res.code).toBe(409);
    expect(res.body.message).toMatch(/starting/);
    expect(rows).toHaveLength(1);
    expect(xendit.created).toHaveLength(createdBefore);
  });
});

describe('pressing gcash after a payment creation was abandoned', () => {
  it('starts a new payment on a retry', async () => {
    const b = await newBooking();
    await insertPayment(b, { method: 'gcash', ageMinutes: 1 });
    const res = await press(b, 'gcash');
    const rows = await rowsOf(b);

    expect(res.code).toBe(200);
    expect(rows).toHaveLength(2);
    expect(rows[1].status).toBe('unpaid');
  });
});

describe('pressing an e-wallet after the payment window', () => {
  it('answers 409 window ended and creates nothing', async () => {
    const b = await newBooking();
    await insertPayment(b, {
      method: 'gcash',
      url: 'https://ewallet.test/old',
      ageMinutes: 15,
    });
    const createdBefore = xendit.created.length;
    const res = await press(b, 'maya');
    const rows = await rowsOf(b);

    expect(res.code).toBe(409);
    expect(res.body.message).toMatch(/window has ended/);
    expect(rows).toHaveLength(1);
    expect(xendit.created).toHaveLength(createdBefore);
  });
});

describe('xendit failing to create the e-wallet payment', () => {
  let failed;
  let failedRows;
  let retry;
  let retryRows;

  beforeAll(async () => {
    const b = await newBooking();
    xendit.failNextCreate = true;
    failed = await press(b, 'gcash');
    failedRows = await rowsOf(b);
    retry = await press(b, 'gcash');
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

  it('starts a new payment on a retry', () => {
    expect(retry.code).toBe(200);
    expect(retryRows).toHaveLength(2);
    expect(retryRows[0].status).toBe('failed');
    expect(retryRows[1].status).toBe('unpaid');
  });
});

describe('pressing gcash 20 times at once', () => {
  let storm;
  let rows;
  let createdBefore;

  beforeAll(async () => {
    const b = await newBooking();
    createdBefore = xendit.created.length;
    xendit.createDelayMs = 150;
    storm = await Promise.all(
      Array.from({ length: 20 }, () => press(b, 'gcash')),
    );
    xendit.createDelayMs = 0;
    rows = await rowsOf(b);
  });

  it('creates one payment row', () => {
    expect(rows).toHaveLength(1);
  });

  it('asks xendit once', () => {
    expect(xendit.created).toHaveLength(createdBefore + 1);
  });

  it('answers exactly one press as the new payment, the rest wait or reuse it', () => {
    const created = storm.filter((r) => r.code === 200 && !r.body.reused);
    const refused = storm.filter((r) => r.code === 409);
    const reused = storm.filter((r) => r.code === 200 && r.body.reused);

    expect(created).toHaveLength(1);
    expect(created.length + refused.length + reused.length).toBe(20);
  });

  it('fails no press with an error', () => {
    expect(storm.every((r) => r.code === 200 || r.code === 409)).toBe(true);
  });
});

describe('e-wallet request validation', () => {
  let unknownMethod;
  let badToken;
  let unknownBooking;
  let notHeld;
  let notHeldRows;

  beforeAll(async () => {
    const b = await newBooking();
    unknownMethod = await press(b, 'paypal');
    badToken = await press(b, 'gcash', { bookingToken: 'not-a-token' });
    unknownBooking = await press(
      '00000000-0000-0000-0000-000000000000',
      'gcash',
      {
        bookingToken: signBookingToken('00000000-0000-0000-0000-000000000000'),
      },
    );
    await pool.query(
      `UPDATE bookings SET booking_status = 'confirmed' WHERE id = $1`,
      [b],
    );
    notHeld = await press(b, 'gcash');
    notHeldRows = await rowsOf(b);
  });

  it('answers 400 for an unknown method', () => {
    expect(unknownMethod.code).toBe(400);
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

describe('the e-wallet webhook', () => {
  let b;
  let wrongToken;
  let afterWrongToken;
  let otherEvent;
  let afterOtherEvent;
  let notSucceeded;
  let afterNotSucceeded;
  let unknownPayment;
  let confirmed;
  let afterConfirmed;
  let rowsAfterConfirmed;
  let emailsAfterConfirmed;
  let repeat;
  let afterRepeat;
  let emailsAfterRepeat;
  let warnsBeforeRepeat;
  let warnsAfterRepeat;
  let lastWarning;

  beforeAll(async () => {
    b = await newBooking();
    const pressed = await press(b, 'gcash');
    const payId = pressed.body.paymentId;

    wrongToken = await webhook(succeeded(payId, 'pr_w'), 'wrong-token');
    afterWrongToken = await bookingState(b);

    otherEvent = await webhook({
      event: 'payment.failed',
      data: { status: 'FAILED', reference_id: payId, id: 'pr_w' },
    });
    afterOtherEvent = await bookingState(b);

    notSucceeded = await webhook({
      event: 'payment.succeeded',
      data: { status: 'PENDING', reference_id: payId, id: 'pr_w' },
    });
    afterNotSucceeded = await bookingState(b);

    unknownPayment = await webhook(
      succeeded('00000000-0000-0000-0000-000000000000', 'pr_x'),
    );

    confirmed = await webhook(succeeded(payId, 'pr_w'));
    afterConfirmed = await bookingState(b);
    rowsAfterConfirmed = await rowsOf(b);
    emailsAfterConfirmed = emailsSentFor(b);

    warnsBeforeRepeat = warnSpy.mock.calls.length;
    repeat = await webhook(succeeded(payId, 'pr_w'));
    afterRepeat = await bookingState(b);
    emailsAfterRepeat = emailsSentFor(b);
    warnsAfterRepeat = warnSpy.mock.calls.length;
    lastWarning = warnSpy.mock.calls.at(-1).join(' ');
  });

  it('answers 401 for a wrong token and changes nothing', () => {
    expect(wrongToken.code).toBe(401);
    expect(afterWrongToken.booking_status).toBe('locked');
  });

  it('accepts another event and changes nothing', () => {
    expect(otherEvent.code).toBe(200);
    expect(afterOtherEvent.booking_status).toBe('locked');
  });

  it('changes nothing for a payment succeeded event that is not succeeded', () => {
    expect(notSucceeded.code).toBe(200);
    expect(afterNotSucceeded.booking_status).toBe('locked');
  });

  it('answers 404 for a payment that does not exist', () => {
    expect(unknownPayment.code).toBe(404);
  });

  it('confirms the booking for a succeeded payment', () => {
    expect(confirmed.code).toBe(200);
    expect(afterConfirmed.booking_status).toBe('confirmed');
    expect(afterConfirmed.queue_number).not.toBeNull();
  });

  it('stores the request id from the webhook with one email', () => {
    expect(rowsAfterConfirmed[0].status).toBe('paid');
    expect(rowsAfterConfirmed[0].xendit_payment_request_id).toBe('pr_w');
    expect(emailsAfterConfirmed).toBe(1);
  });

  it('answers 200 to a repeat delivery, sends no second email and keeps the queue number', () => {
    expect(repeat.code).toBe(200);
    expect(emailsAfterRepeat).toBe(1);
    expect(afterRepeat.queue_number).toBe(afterConfirmed.queue_number);
  });

  it('logs the repeat as a possible duplicate charge', () => {
    expect(warnsAfterRepeat).toBe(warnsBeforeRepeat + 1);
    expect(lastWarning).toMatch(/already confirmed booking/);
  });
});

describe('the e-wallet webhook without a payment request id', () => {
  it('keeps the id saved at creation', async () => {
    const b = await newBooking();
    const res = await press(b, 'gcash');
    const createdRequestId = (await rowsOf(b))[0].xendit_payment_request_id;
    await webhook({
      event: 'payment.succeeded',
      data: {
        id: 'pymt_only',
        status: 'SUCCEEDED',
        reference_id: res.body.paymentId,
      },
    });
    const rows = await rowsOf(b);

    expect(rows[0].status).toBe('paid');
    expect(rows[0].xendit_payment_request_id).toBe(createdRequestId);
  });
});
