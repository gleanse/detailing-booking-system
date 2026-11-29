const pool = require('../../config/database');

// a payment attempt stays open for 14 minutes, the invoice and the e-wallet last 15
const startPaymentAttempt = async ({
  bookingId,
  amount,
  amountPaid,
  method,
}) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // held only for this decision, so two presses cannot both create a payment
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1::text))', [
      bookingId,
    ]);

    const latest = await client.query(
      `
      SELECT id, status, payment_method, checkout_url,
             xendit_invoice_id, xendit_payment_request_id,
             (created_at > NOW() - INTERVAL '14 minutes') AS within_window
      FROM payments
      WHERE booking_id = $1 AND status <> 'failed'
      ORDER BY created_at DESC
      LIMIT 1
    `,
      [bookingId],
    );

    if (latest.rows[0]) {
      await client.query('COMMIT');
      const payment = latest.rows[0];
      const open = payment.status === 'unpaid' && payment.within_window;
      return { state: open ? 'open' : 'ended', payment };
    }

    const created = await client.query(
      `
      INSERT INTO payments (
        booking_id,
        amount,
        amount_paid,
        remaining_balance,
        payment_method,
        status
      ) VALUES ($1, $2, $3, $4, $5, 'unpaid')
      RETURNING *
    `,
      [bookingId, amount, amountPaid, amount - amountPaid, method],
    );

    await client.query('COMMIT');
    return { state: 'created', payment: created.rows[0] };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
};

const markPaymentFailed = async (paymentId) => {
  await pool.query(
    `UPDATE payments SET status = 'failed' WHERE id = $1 AND status = 'unpaid'`,
    [paymentId],
  );
};

module.exports = { startPaymentAttempt, markPaymentFailed };
