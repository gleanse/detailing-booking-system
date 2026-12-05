// export.routes.js - CSV / Excel export ng reports (JSON API, naka-mount sa /api/admin/reports)
const express = require('express');
const ExcelJS = require('exceljs');
const pool = require('../../../config/database');
const { logAudit } = require('../../../shared/utils/audit');

const router = express.Router();

const TZ = 'Asia/Manila';
const MAX_DAYS = 366;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// timestamptz -> 'YYYY-MM-DD HH24:MI' (Manila time)
const ts = (col) => `TO_CHAR(${col} AT TIME ZONE '${TZ}', 'YYYY-MM-DD HH24:MI')`;

// type: 'text' | 'money' | 'bool'
const REPORTS = {
  bookings: {
    title: 'Bookings',
    columns: [
      { header: 'Reference',      key: 'reference_code', width: 16 },
      { header: 'Customer',       key: 'customer_name',  width: 24 },
      { header: 'Email',          key: 'customer_email', width: 28 },
      { header: 'Service',        key: 'service_name',   width: 22 },
      { header: 'Variant',        key: 'variant_name',   width: 18 },
      { header: 'Price',          key: 'variant_price',  width: 12, type: 'money' },
      { header: 'Booking Date',   key: 'booking_date',   width: 14 },
      { header: 'Source',         key: 'source',         width: 10 },
      { header: 'Payment Method', key: 'payment_method', width: 16 },
      { header: 'Amount Paid',    key: 'amount_paid',    width: 13, type: 'money' },
      { header: 'Payment Status', key: 'payment_status', width: 15 },
      { header: 'Status',         key: 'status',         width: 14 },
      { header: 'Booking Status', key: 'booking_status', width: 15 },
    ],
    sql: `
      SELECT b.reference_code,
             COALESCE(b.guest_name, u.name)   AS customer_name,
             COALESCE(b.guest_email, u.email) AS customer_email,
             s.name  AS service_name,
             sv.name AS variant_name,
             sv.price AS variant_price,
             TO_CHAR(COALESCE(a.date, b.created_at::date), 'YYYY-MM-DD') AS booking_date,
             CASE WHEN b.is_walkin THEN 'Walk-in' ELSE 'Online' END AS source,
             b.payment_method,
             p.amount_paid,
             p.status AS payment_status,
             b.status,
             b.booking_status
      FROM bookings b
      LEFT JOIN users u             ON u.id  = b.user_id
      LEFT JOIN availability a      ON a.id  = b.availability_id
      LEFT JOIN services s          ON s.id  = b.service_id
      LEFT JOIN service_variants sv ON sv.id = b.variant_id
      LEFT JOIN LATERAL (
        SELECT amount_paid, status FROM payments
        WHERE booking_id = b.id
        ORDER BY created_at DESC LIMIT 1
      ) p ON true
      WHERE b.booking_status IN ('confirmed', 'cancelled', 'expired')
        AND COALESCE(a.date, b.created_at::date) BETWEEN $1::date AND $2::date
      ORDER BY COALESCE(a.date, b.created_at::date) DESC, b.created_at DESC
    `,
  },

  payments: {
    title: 'Payments',
    columns: [
      { header: 'Reference',    key: 'reference_code',    width: 16 },
      { header: 'Customer',     key: 'customer_name',     width: 24 },
      { header: 'Amount',       key: 'amount',            width: 12, type: 'money' },
      { header: 'Paid',         key: 'amount_paid',       width: 12, type: 'money' },
      { header: 'Balance',      key: 'remaining_balance', width: 12, type: 'money' },
      { header: 'Method',       key: 'payment_method',    width: 10 },
      { header: 'Status',       key: 'status',            width: 12 },
      { header: 'Fully Paid',   key: 'is_fully_paid',     width: 11, type: 'bool' },
      { header: 'Paid At',      key: 'paid_at',           width: 18 },
      { header: 'Refunded At',  key: 'refunded_at',       width: 18 },
      { header: 'Created At',   key: 'created_at',        width: 18 },
    ],
    sql: `
      SELECT b.reference_code,
             COALESCE(b.guest_name, u.name) AS customer_name,
             p.amount, p.amount_paid, p.remaining_balance,
             b.payment_method, p.status, p.is_fully_paid,
             ${ts('p.paid_at')}     AS paid_at,
             ${ts('p.refunded_at')} AS refunded_at,
             ${ts('p.created_at')}  AS created_at
      FROM payments p
      LEFT JOIN bookings b ON b.id = p.booking_id
      LEFT JOIN users u    ON u.id = b.user_id
      WHERE (p.created_at AT TIME ZONE '${TZ}')::date BETWEEN $1::date AND $2::date
      ORDER BY p.created_at DESC
    `,
  },
};

// YYYY-MM-DD ng Manila ngayon, offset by `daysAgo`
function manilaDate(daysAgo = 0) {
  const d = new Date(Date.now() - daysAgo * 86400000);
  return d.toLocaleDateString('en-CA', { timeZone: TZ });
}

function parseRange(query) {
  const from = query.from || manilaDate(29);
  const to = query.to || manilaDate(0);

  if (!DATE_RE.test(from) || !DATE_RE.test(to)) {
    return { error: 'Invalid date. Use YYYY-MM-DD.' };
  }
  const f = new Date(`${from}T00:00:00Z`);
  const t = new Date(`${to}T00:00:00Z`);
  if (Number.isNaN(f.getTime()) || Number.isNaN(t.getTime())) {
    return { error: 'Invalid date.' };
  }
  if (f > t) return { error: '"From" must be before or equal to "To".' };
  if ((t - f) / 86400000 > MAX_DAYS) {
    return { error: `Date range is too long (max ${MAX_DAYS} days).` };
  }
  return { from, to };
}

// ---------- CSV ----------
function csvCell(value, type) {
  if (value === null || value === undefined) return '';
  if (type === 'bool') return value ? 'Yes' : 'No';
  if (type === 'money') return Number(value).toFixed(2);

  let s = String(value);
  // CSV injection: huwag hayaang gawing formula ng Excel ang laman (hal. guest name na "=HYPERLINK(...)")
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function buildCsv(columns, rows) {
  const head = columns.map((c) => csvCell(c.header)).join(',');
  const body = rows.map((r) => columns.map((c) => csvCell(r[c.key], c.type)).join(','));
  // BOM sa unahan para tama ang basa ng Excel sa UTF-8 (₱, ñ, etc.)
  return '\uFEFF' + [head, ...body].join('\r\n') + '\r\n';
}

// ---------- XLSX ----------
async function sendXlsx(res, report, rows, filename) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Herco Admin';
  wb.created = new Date();

  const ws = wb.addWorksheet(report.title, { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = report.columns.map((c) => ({ header: c.header, key: c.key, width: c.width }));

  ws.getRow(1).font = { bold: true };
  ws.autoFilter = { from: 'A1', to: { row: 1, column: report.columns.length } };

  rows.forEach((r) => {
    const out = {};
    report.columns.forEach((c) => {
      let v = r[c.key];
      if (v === null || v === undefined) v = '';
      else if (c.type === 'money') v = Number(v);
      else if (c.type === 'bool') v = v ? 'Yes' : 'No';
      out[c.key] = v;
    });
    ws.addRow(out);
  });

  report.columns.forEach((c, i) => {
    if (c.type === 'money') ws.getColumn(i + 1).numFmt = '"₱"#,##0.00';
  });

  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
  res.setHeader('Content-Disposition', `attachment; filename="${filename}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
}

// GET /api/admin/reports/export?type=bookings|payments&format=csv|xlsx&from=YYYY-MM-DD&to=YYYY-MM-DD
router.get('/export', async (req, res) => {
  const type = String(req.query.type || '');
  const format = String(req.query.format || 'csv');

  const report = REPORTS[type];
  if (!report) {
    return res.status(400).json({ success: false, message: 'Invalid report type.' });
  }
  if (!['csv', 'xlsx'].includes(format)) {
    return res.status(400).json({ success: false, message: 'Invalid format.' });
  }

  const range = parseRange(req.query);
  if (range.error) {
    return res.status(400).json({ success: false, message: range.error });
  }

  try {
    const { rows } = await pool.query(report.sql, [range.from, range.to]);

    await logAudit(req, 'Exported report', null, null,
      `${report.title} (${format.toUpperCase()}) ${range.from} to ${range.to}, ${rows.length} rows`);

    const filename = `herco-${type}-${range.from}_to_${range.to}`;

    if (format === 'xlsx') {
      return await sendXlsx(res, report, rows, filename);
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}.csv"`);
    res.send(buildCsv(report.columns, rows));
  } catch (err) {
    console.error('GET /reports/export error:', err);
    if (!res.headersSent) {
      res.status(500).json({ success: false, message: 'Failed to export report.' });
    } else {
      res.end();
    }
  }
});

module.exports = router;
