// admin.routes.js - JSON API ONLY (used by apiRouter)
// Pinagsama-sama dito ang mga admin routes, nasa routes/ at reports/ ang mismong code
const express = require('express');
const router = express.Router();

router.use(require('./routes/dashboard.routes'));
router.use(require('./routes/bookings.routes'));
router.use(require('./routes/services.routes'));
router.use(require('./routes/availability.routes'));
router.use(require('./routes/accounts.routes'));
router.use(require('./routes/payments.routes'));
router.use(require('./routes/customers.routes'));
router.use(require('./routes/audit.routes'));
router.use(require('./reports/summary.routes'));
router.use(require('./reports/revenue.routes'));
router.use(require('./reports/sales.routes'));

module.exports = router;
