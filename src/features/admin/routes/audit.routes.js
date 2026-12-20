const { sendServerError } = require('../../../shared/utils/http-error');
const express = require('express');
const router = express.Router();
const pool = require('../../../config/database');

// GET /api/admin/audit-logs
router.get('/audit-logs', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT al.id,al.action,al.target_table,al.target_id,al.details,al.created_at,u.name AS user_name
      FROM audit_logs al LEFT JOIN users u ON u.id=al.user_id
      ORDER BY al.created_at DESC LIMIT 500
    `);
    res.json({ success: true, data: result.rows });
  } catch (err) {
    return sendServerError(res, err);
  }
});

module.exports = router;
