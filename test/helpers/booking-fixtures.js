const pool = require('../../src/config/database');
const { lockSlot } = require('../../src/features/bookings/queries');

// one service with one open slot for tomorrow, the test books against it and cleanup removes everything it created
async function createSlot({ name, price = 1, downPayment = 1, capacity = 60 }) {
  const service = await pool.query(
    `INSERT INTO services (name, price, down_payment_amount) VALUES ($1, $2, $3) RETURNING id`,
    [name, price, downPayment],
  );
  const serviceId = service.rows[0].id;
  const slot = await pool.query(
    `INSERT INTO availability (service_id, date, capacity, is_open)
     VALUES ($1, CURRENT_DATE + 1, $2, true) RETURNING id`,
    [serviceId, capacity],
  );
  const availabilityId = slot.rows[0].id;

  async function cleanup() {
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
    await pool.query(`DELETE FROM availability WHERE id = $1`, [
      availabilityId,
    ]);
    await pool.query(`DELETE FROM services WHERE id = $1`, [serviceId]);
  }

  return { serviceId, availabilityId, cleanup };
}

// each call holds one more booking on the slot from its own ip, so no ip hits the hold limit
function bookingMaker({ serviceId, availabilityId }, ipPrefix) {
  let counter = 0;
  return async () => {
    const ip = `${ipPrefix}.${++counter}`;
    const booking = await lockSlot({
      availabilityId,
      serviceId,
      variantId: null,
      userId: null,
      ipAddress: ip,
    });
    return { id: booking.id, ip };
  };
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

module.exports = { createSlot, bookingMaker, insertPayment };
