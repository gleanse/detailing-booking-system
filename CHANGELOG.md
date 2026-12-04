# Changelog

All notable changes to this project are documented in this file.



![Version](https://img.shields.io/badge/version-1.5.0-blue)




![Status](https://img.shields.io/badge/status-stable-brightgreen)




![Release Date](https://img.shields.io/badge/released-2026--12--01-informational)



---

## [1.5.0] - 2026-12-01

GCash and Maya payments next to the existing invoice flow, with one live payment per booking and no double charge. Public and customer pages are refreshed, and the codebase is reorganized by feature.

### Upgrade notes

Run the database migrations before deploying. `invoice_url` on `payments` is renamed to `checkout_url`, and `payment_method` and `xendit_payment_request_id` are added. Xendit must also send the e-wallet "Payment Succeeded" webhook to `/api/payments/webhook`, using the same webhook token as the invoice webhook.

### Added

| Change | Area |
|---|---|
| GCash and Maya checkout through Xendit payment requests | Payments |
| Payment method selector in the booking wizard: GCash, Maya, and other payment methods (invoice) | Bookings |
| One live payment per booking, with a per-booking lock so a double press cannot start two payments | Payments |
| Continue payment: the wizard asks the server for the open payment, and the failed page returns to the held booking | Bookings |
| E-wallet payments are read by reconcile and cancel, and a live checkout is never released | Payments |
| Automated checks for e-wallet checkout, e-wallet settle, and invoice checkout against the local database | Tests |
| Deployment guide for Render and a standalone production Docker setup | Docs |
| Before and after slider, hero motion, status card and scroll reveals on the landing page | Landing |
| Customer services page, customer navbar with logo and services menu, and a floating book now button | Customer |
| Bookings page separated from the account page | Customer |
| QR code on the walk-in PDF slip | Staff |
| Edit account on the users page | Admin |
| Toggleable academic demo notice on public pages, set by `DEMO_NOTICE` | Public |

### Changed

| Change | Area |
|---|---|
| Invoice and e-wallet buttons share one checkout rule in `payments/checkout.js` | Payments |
| Payment code organized under `payments/invoice` and `payments/ewallet`, with shared queries in `payments/queries.js` | Payments |
| `invoice_url` renamed to `checkout_url`, schema snapshot updated | Database |
| Staff, customer, bookings and track code reorganized into controller, queries, routes and views per feature | Structure |
| Customer account and auth logic split, auth lives in `customer/auth/` | Customer |
| Staff account routes renamed from `/api/admin/staff` to `/api/admin/accounts` | Admin |
| Unused signup page, its route and its script removed | Auth |
| Database chosen by `DATABASE_URL`, with `DB_SSL` for hosted databases | Database |
| Landing page layout and sections rebuilt | Landing |
| Public service cards redesigned with see more and a balanced layout | Services |
| Public navbars matched to the sign in navbar, with an about link | UI |
| Signed-in customers are sent to their account from the booking flow | Bookings |
| Customer sign in pages split side by side on desktop with a wider form | Auth UI |
| Walk-in slip is black and white | Staff |
| Service duration limited to 1-24 hours, and service images to JPG or PNG | Admin |

### Fixed

| Change | Area |
|---|---|
| Account creation was open to anyone without logging in, now admin-only at `POST /api/admin/accounts` | Auth, Admin |
| Confirmation page no longer bounces back into the wizard after a finished booking | Bookings |
| Maya checkout failed to start because it requires a cancel return URL | Payments |
| E-wallet webhook saved the payment id instead of the payment request id | Payments |
| Stray require line in customer signup verification | Customer |
| Walk-in QR codes are stored in Cloudinary through a shared QR helper | Staff |
| Deleting availability that has bookings is blocked with a clear message | Admin |
| Today's date and timestamps use Manila time regardless of device timezone | Customer |
| Time left after a refresh comes from the server clock | Bookings |
| Change password fields are no longer trimmed | Customer |

---

## [1.4.0] - 2026-11-12

Security hardening: login protection, safer sessions and cookies, correct visitor addresses behind the proxy, and a demo seed that matches the app. Details are in [docs/SECURITY.md](docs/SECURITY.md).

### Added

| Change | Area |
|---|---|
| Customer login limit, 5 wrong tries per email and address and 20 per address, then a 15 minute block | Auth |
| Fresh session id at customer login, and other devices signed out when the password changes | Auth |
| Wrong code and resend limits on password reset and email change | Auth |
| Login and logout events in the audit log | Admin |
| Security reference rewritten per protection, with titles and known trade-offs | Docs |

### Changed

| Change | Area |
|---|---|
| Guests are tracked by their real visitor address, `trust proxy` is set to 3 for Cloudflare plus Render | Security |
| Session cookie uses `sameSite: lax` in production instead of `none` | Security |
| Staff login block restored to 15 minutes after a temporary test value | Security |
| Admin walk-in reference codes use the `HRC-` format like online bookings | Bookings |
| Demo seed follows how the app really writes data, with `@example.test` demo accounts | Database |
| Schema reference updated with timezone columns and `email_verified`, snapshots v1.11.0 and v1.12.0 added | Database |

### Fixed

| Change | Area |
|---|---|
| Guest strikes and blocks were split across proxy addresses, so slow abandons never reached a block | Security |
| Account endpoints no longer send raw error text to the browser | Security |
| Down payment migration failed on existing services, it now backfills before requiring the column | Database |
| Staff booking modal did not open from unfinished jobs | Staff |
| Back button after login no longer loses the session | Auth |
| Login page logo centering and favicon | Auth UI |

---

## [1.3.0] - 2026-11-09

Staff app redesign: board, in-app scanner, account page, and consistent queue numbering.

### Added

| Change | Area |
|---|---|
| In-app QR scanner on the Scan tab, reads booking codes with jsQR, with a typed-code fallback | Staff |
| Account page with editable name and phone, saved through a staff profile route | Staff |
| Password change and email change by one-time code, locked after five wrong codes | Staff, Auth |
| Shared top bar with the Herco mark and an account button on every staff page | Staff UI |
| Future date picker on walk-in when today has no slot | Staff |
| Stat card filters on the board, filtering today's bookings and the upcoming list | Staff |
| Unfinished jobs section above the board, collapsed by default, with a count and hint | Staff |

### Changed

| Change | Area |
|---|---|
| Queue numbers stay unique per slot and are never reused across online, admin walk-in, staff walk-in, and reschedule | Bookings |
| Board groups today's bookings by service and includes carried-over jobs from the last 7 days | Staff |
| Board, Upcoming, Walk-in, and Account share the same header and row design | Staff UI |
| Logout moved from the Board to the Account page, behind a confirmation popup | Staff |

### Fixed

| Change | Area |
|---|---|
| Cancelled queue numbers are no longer reused | Bookings |
| Reschedule renumbers moved bookings and skips cancelled or picked up ones | Bookings |
| Staff-facing user input is escaped before it is rendered | Staff |
| Account page had no top bar | Staff UI |

### Removed

| Change | Area |
|---|---|
| Board filter tabs, My In Progress and Done boxes, and the old Dashboard header | Staff |
| Logout button and popup from the Board, Scan, and Walk-in title rows | Staff |

---

## [1.2.0] - 2026-11-08

Booking and payment hardening. Security details are in [docs/SECURITY.md](docs/SECURITY.md) and test evidence in [docs/DOUBLE-BOOKING-TEST-REPORT.md](docs/DOUBLE-BOOKING-TEST-REPORT.md).

### Added

| Change | Area |
|---|---|
| Atomic capacity check when locking a slot, so simultaneous requests cannot double book | Bookings |
| Hold caps, 2 per logged in account and 5 per guest network | Bookings |
| Signed token required to release, edit or pay for a hold | Bookings |
| Closed tab detection, a hold whose page never comes back is freed after 60 seconds | Bookings |
| Email verification with a code before sign in | Auth |
| Redesigned customer sign in and sign up pages | Auth UI |
| Reconcile job that frees a held booking only on Xendit's word | Bookings, Payments |
| Same checkout is reused when pay is pressed twice | Payments |
| Single active session per staff and admin account | Auth |
| Refund tracking, walk-in down payments and final price adjustment | Payments, Staff |
| Automated test scripts T1 to T14 | Tooling |

### Changed

| Change | Area |
|---|---|
| Down payment is a flat service amount instead of full or 50 percent | Payments |
| Payment starts extend the hold to 16 minutes, the invoice lasts 15 | Payments |
| Cancel settles invoices with Xendit before releasing a slot | Bookings |
| Timestamps stored with time zone and dates use Asia/Manila | Database |
| Block message shows hours and minutes and mentions unused reservations | Bookings |
| Landing page and navbar redesigned | Landing |

### Fixed

| Change | Area |
|---|---|
| Invoice webhook is safe to repeat, one confirmation and one email | Payments |
| A paid customer on an expired booking is still confirmed | Payments |
| Release is refused when a payment has started | Bookings |
| Weekly purge failed on bookings with payment rows | Cron |
| Success page no longer shows an error to a paid customer when the first check fails | Bookings |
| Switching service frees the previously held slot | Bookings |
| Queue numbering is consistent across booking flows | Bookings |
| Past dates are rejected on walk-in | Staff |

---

## [1.1.0] - 2026-10-22

Security and polish release.

### Changed

| Change | Area |
|---|---|
| Staff account routes renamed from `/api/admin/staff` to `/api/admin/accounts` | Admin |
| Admin notifications are clickable and open the booking with the search prefilled | Admin UI |
| Chrome autofill no longer turns login inputs white | Auth UI |
| `XENDIT_WEBHOOK_TOKEN` is now required by the invoice webhook and documented in the env example | Bookings, Config |
| Prettier config added so formatting matches `main` | Tooling |

### Removed

| Change | Area |
|---|---|
| Unused signup page, its route and its script | Auth |

### Fixed

| Change | Area |
|---|---|
| Account creation was open to anyone without logging in, now admin-only at `POST /api/admin/accounts` | Auth, Admin |
| Invoice webhook accepted unauthenticated requests, now verifies `x-callback-token` | Bookings |

---

## [1.0.0] - 2026-09-11

Defended baseline, stabilized after panel feedback.

### Added

| Change | Area |
|---|---|
| Rate limiting on login endpoint | Auth |
| Redis migration (Upstash to ioredis) | Session, OTP, Cron, Password Reset |
| Docker dev/prod compose setup | Infra |
| Automated database migration and seed scripts | Database |
| Skeleton loading states on admin pages | Admin UI |

### Fixed

| Change | Area |
|---|---|
| Post-defense bug fixes | Login, Admin, Payment, Reschedule |
| Image upload MIME type validation | Uploads |

### Changed

| Change | Area |
|---|---|
| Codebase formatted with Prettier | Tooling |
| Admin pages inline JS extracted into separate files | Admin |
| Navbar redesigned, feature static files reorganized | Landing |

---
