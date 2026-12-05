const pool = require('../../config/database');

// Hindi niya ipapa-fail ang request kapag nag-error ang audit log
async function logAudit(req, action, targetTable, targetId, details) {
  try {
    await pool.query(
      `INSERT INTO audit_logs (user_id, action, target_table, target_id, details)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        req.session?.user?.id || null,
        action,
        targetTable || null,
        targetId || null,
        details || null,
      ]
    );
  } catch (err) {
    console.error('Audit log error:', err);
  }
}

module.exports = { logAudit };
