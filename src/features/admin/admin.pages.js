// admin.pages.js - serves HTML pages ONLY (used by pagesRouter)
const express = require('express');
const router  = express.Router();
const path    = require('path');

const PAGES_DIR = path.join(__dirname, 'pages');

router.get('/admin.css',       (req, res) => res.sendFile(path.join(__dirname, 'admin.css')));
router.get('/admin-layout.js', (req, res) => res.sendFile(path.join(__dirname, 'admin-layout.js')));
router.get('/dashboard.js',    (req, res) => res.sendFile(path.join(PAGES_DIR, 'dashboard.js')));
router.get('/audit.js',        (req, res) => res.sendFile(path.join(PAGES_DIR, 'audit.js')));
router.get('/availability.js', (req, res) => res.sendFile(path.join(PAGES_DIR, 'availability.js')));
router.get('/bookings.js',     (req, res) => res.sendFile(path.join(PAGES_DIR, 'bookings.js')));
router.get('/walkins.js',      (req, res) => res.sendFile(path.join(PAGES_DIR, 'walkins.js')));
router.get('/reschedule.js',   (req, res) => res.sendFile(path.join(PAGES_DIR, 'reschedule.js')));
router.get('/service.js',      (req, res) => res.sendFile(path.join(PAGES_DIR, 'service.js')));
router.get('/staff.js',        (req, res) => res.sendFile(path.join(PAGES_DIR, 'staff.js')));
router.get('/payments.js',     (req, res) => res.sendFile(path.join(PAGES_DIR, 'payments.js')));
router.get('/customers.js',    (req, res) => res.sendFile(path.join(PAGES_DIR, 'customers.js')));
router.get('/reports.js',      (req, res) => res.sendFile(path.join(PAGES_DIR, 'reports.js')));
router.get('/reports-sales.js', (req, res) => res.sendFile(path.join(PAGES_DIR, 'reports-sales.js')));

router.get('/',             (req, res) => res.redirect('/admin/dashboard'));
router.get('/dashboard',    (req, res) => res.sendFile(path.join(PAGES_DIR, 'dashboard.html')));
router.get('/bookings',     (req, res) => res.sendFile(path.join(PAGES_DIR, 'bookings.html')));
router.get('/walkins',      (req, res) => res.sendFile(path.join(PAGES_DIR, 'walkins.html')));
router.get('/services',     (req, res) => res.sendFile(path.join(PAGES_DIR, 'services.html')));
router.get('/availability', (req, res) => res.sendFile(path.join(PAGES_DIR, 'availability.html')));
router.get('/staff',        (req, res) => res.sendFile(path.join(PAGES_DIR, 'staff.html')));
router.get('/payments',     (req, res) => res.sendFile(path.join(PAGES_DIR, 'payments.html')));
router.get('/customers',    (req, res) => res.sendFile(path.join(PAGES_DIR, 'customers.html')));
router.get('/audit',        (req, res) => res.sendFile(path.join(PAGES_DIR, 'audit.html')));
router.get('/reschedule',   (req, res) => res.sendFile(path.join(PAGES_DIR, 'reschedule.html')));
router.get('/reports',      (req, res) => res.sendFile(path.join(PAGES_DIR, 'reports.html')));
module.exports = router;