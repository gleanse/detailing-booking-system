// E-WALLET ROUTES
const express = require('express');
const router = express.Router();
const { createEwalletPayment, handleEwalletWebhook } = require('./controller');

router.post('/ewallet', createEwalletPayment);
router.post('/webhook', handleEwalletWebhook);

module.exports = router;
