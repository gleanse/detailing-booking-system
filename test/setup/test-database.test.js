const pool = require('../../src/config/database');
const { TEST_DB_NAME } = require('../helpers/test-env');

afterAll(() => pool.end());

describe('test database', () => {
  it('connects to the dedicated test database', async () => {
    const { rows } = await pool.query('SELECT current_database() AS name');
    expect(rows[0].name).toBe(TEST_DB_NAME);
  });

  it('has the migrated schema', async () => {
    const { rows } = await pool.query(
      `SELECT to_regclass('public.bookings') AS bookings,
              to_regclass('public.pgmigrations') AS migrations`,
    );
    expect(rows[0].bookings).not.toBeNull();
    expect(rows[0].migrations).not.toBeNull();
  });
});
