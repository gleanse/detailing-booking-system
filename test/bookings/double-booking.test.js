// DOUBLE BOOKING RACE
// fires many lock requests at the same moment at a date with capacity 3
// set RACE_ROUNDS to repeat the race more times than the default
const pool = require('../../src/config/database');
const { lockSlot } = require('../../src/features/bookings/queries');

const CAPACITY = 3;
const REQUESTS = 50;
const ROUNDS = Number(process.env.RACE_ROUNDS || 20);

async function runRace() {
  const service = await pool.query(
    `INSERT INTO services (name, price, down_payment_amount) VALUES ('race test', 1, 1) RETURNING id`,
  );
  const serviceId = service.rows[0].id;
  const slot = await pool.query(
    `INSERT INTO availability (service_id, date, capacity, is_open)
     VALUES ($1, CURRENT_DATE + 1, $2, true) RETURNING id`,
    [serviceId, CAPACITY],
  );
  const availabilityId = slot.rows[0].id;

  try {
    const results = await Promise.all(
      Array.from({ length: REQUESTS }, (_, i) =>
        lockSlot({
          availabilityId,
          serviceId,
          variantId: null,
          userId: null,
          ipAddress: `10.0.0.${i}`,
        })
          .then(() => 'got a slot')
          .catch((e) =>
            e.code === 'SLOT_FULL' ? 'refused' : `error ${e.message}`,
          ),
      ),
    );

    const got = results.filter((r) => r === 'got a slot').length;
    const refused = results.filter((r) => r === 'refused').length;
    const held = await pool.query(
      `SELECT COUNT(*)::int AS n FROM bookings
       WHERE availability_id = $1 AND booking_status IN ('locked', 'confirmed')`,
      [availabilityId],
    );

    return { errors: results.length - got - refused, held: held.rows[0].n };
  } finally {
    await pool.query(`DELETE FROM bookings WHERE availability_id = $1`, [
      availabilityId,
    ]);
    await pool.query(`DELETE FROM availability WHERE id = $1`, [
      availabilityId,
    ]);
    await pool.query(`DELETE FROM services WHERE id = $1`, [serviceId]);
  }
}

afterAll(() => pool.end());

describe('double booking race', () => {
  it.each(Array.from({ length: ROUNDS }, (_, i) => i + 1))(
    'round %i never holds more than the capacity',
    async () => {
      const { errors, held } = await runRace();
      expect(errors).toBe(0);
      expect(held).toBeLessThanOrEqual(CAPACITY);
    },
  );
});
