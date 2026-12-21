const pool = require('../../config/database');

async function isCustomerBlocked(userId) {
  if (!userId) return false;
  const result = await pool.query(
    'SELECT is_blocked FROM users WHERE id = $1',
    [userId]
  );
  return result.rows[0]?.is_blocked === true;
}

module.exports = { isCustomerBlocked };