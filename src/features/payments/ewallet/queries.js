const pool = require('../../../config/database');

const saveEwalletRequest = async ({ paymentId, requestId, checkoutUrl }) => {
  await pool.query(
    `UPDATE payments SET xendit_payment_request_id = $2, checkout_url = $3 WHERE id = $1`,
    [paymentId, requestId, checkoutUrl],
  );
};

module.exports = { saveEwalletRequest };
