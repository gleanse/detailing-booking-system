# Credential Rotation: Hosted Setup

Applies to the hosted deployment: the app on Render, the database on Supabase, and Xendit, Brevo and Cloudinary as external services. A VPS deployment with Docker compose needs a different guide, because the database and Redis passwords live in the server `.env` and compose, and there is no Render step.

How to rotate every secret the hosted setup uses, in an order that keeps downtime short. Do it by hand in each provider's dashboard. A script is not worth it, because most keys are issued in dashboards and Render's API can replace the whole variable list in one call.

Dashboard menu names change over time, so look for the equivalent if a name below no longer matches.

## When to rotate

- A key or connection URL was pasted into a chat, log, screenshot or commit
- A team member with access leaves
- Routine hygiene, for example once a semester

## Credentials

| Variable | Issued in | Old and new work together | What breaks until updated |
|---|---|---|---|
| `XENDIT_SECRET_KEY` | Xendit, Settings, API keys | Yes | Nothing, while the old key is kept |
| `BREVO_API_KEY` | Brevo, SMTP and API, API keys | Yes | Nothing, while the old key is kept |
| `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Cloudinary, Settings, API keys | Yes | Nothing, while the old pair is kept |
| `DATABASE_URL` | Supabase, Project Settings, Database, reset database password | No | The whole app and every migrate or seed command |
| `XENDIT_WEBHOOK_TOKEN` | Xendit, Settings, Webhooks, verification token (cannot be regenerated) | Not rotatable | Nothing, keep it equal to the value Xendit shows |
| `SESSION_SECRET` | Generated locally | No | Everyone is signed out, nothing else |
| `REDIS_URL` | Redis host | Depends on host | Sessions and rate limits, rotate only if exposed |

## Order

Credentials where old and new work together go first. The ones that cut off the old value immediately are changed together, right before updating Render.

1. Create new keys. Change nothing live yet.
   - Xendit: generate a new secret key for the same mode (test or live) that Render uses.
   - Brevo: create a new API key.
   - Cloudinary: generate a new key pair.
2. Generate the random secret locally for `SESSION_SECRET`:

   ```bash
   openssl rand -hex 32
   ```

3. Cut off the old database password. Do step 4 immediately after, because the app is broken until Render has the new value.
   - Supabase: reset the database password and build the new URL. Avoid special characters in the password, or URL-encode them.
   - The Xendit webhook verification token cannot be regenerated, so it stays as it is. Keep `XENDIT_WEBHOOK_TOKEN` equal to the value Xendit shows.
4. Update Render with the single-variable editor, never the bulk text box, which can replace the whole list. Set `DATABASE_URL`, `XENDIT_SECRET_KEY`, `SESSION_SECRET`, `BREVO_API_KEY`, `CLOUDINARY_API_KEY` and `CLOUDINARY_API_SECRET`. Save them all and let it redeploy once.
5. Update every other place the values live:
   - local `.env`
   - the server `.env` when running the production Docker compose
   - the `DATABASE_URL` used in migrate and seed commands from now on
6. Test on the live site:
   - log in
   - make one booking and pay with GCash or Maya
   - confirm the queue number and reference code appear, which proves the webhook token is correct
7. Revoke the old Xendit, Brevo and Cloudinary keys.

## Checks

- Render logs show `Connected to PostgreSQL database` and no connection errors
- The Xendit webhook delivery log shows `200` for the last test payment, not `401`
- Both Xendit webhook URLs still point at the live site: `/api/booking/webhook` for invoices and `/api/payments/webhook` for e-wallets

## Notes

- Never paste a real URL, key or password into a chat or commit. Use the inline form for scripts so nothing is saved in the shell session, for example `DATABASE_URL='...' npm run migrate up`.
- Rotating `SESSION_SECRET` signs every user out. That is expected.
- The Xendit dashboard offers no regenerate option for the webhook token. If it is ever exposed, ask Xendit support, because anyone holding it can send a fake paid webhook.