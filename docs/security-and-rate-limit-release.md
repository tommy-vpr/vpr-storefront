# VPR first-deployment preparation

## Code changes

- Next and eslint-config-next 16.4.6; React and React DOM 19.2.9 (the LITTO-tested
  patch line). Registry latest React was 19.3.1; this release does not adopt that
  feature update. Payload remains pinned to 3.90.2 and its startup release patch.
- Patched transitive proxy-addr 2.0.8 and cross-spawn 7.1.2. Production npm audit
  reports zero critical, 21 high, 25 moderate and 2 low findings. This is not an
  all-dependencies-clean audit. Both lockfiles have been synchronized.
- Shared limiter checks login, reset-email request, authenticated checkout and
  guest order lookup before downstream WMS effects. Signup remains invitation-only.
  Invite-token acceptance, password-reset completion, profile changes, aftercare
  and Payload admin authentication are not covered by these new checks.
- Separate `__Host-vpr_limiter` signed session cookie, HMAC identifiers, Vercel's
  trusted IP header, HTTPS, no-store, no redirects, 2.5-second deadline, no automatic
  retries and generic fail-closed errors. Missing/false flag preserves existing
  behavior. No quiz, coupon worker or CRON_SECRET is added.
- Pool diagnostics capture hold duration at release and distinguish connecting
  from checked-out clients. Pool size/timeouts and caching remain unchanged.

## Development versus content authoring

Local `.env.local` uses the separate `storefront_vpr_dev` database on localhost
port 5432 for DATABASE_URL, DIRECT_URL and PAYLOAD_DATABASE_URL. PAYLOAD_DB_PUSH
stays false. The existing Prisma migration and all five Payload migrations ran
successfully on that fresh database. No production database was modified.

Local email, payment, cloud-storage and WMS secrets are blank. Configure only
development endpoints/fixtures for testing. Real content remains in the transferred
Supabase project. A protected hosted CMS can later author that content directly;
no development database is promoted or copied over production.

The original checkout's previous environment was preserved locally in an ignored
`.env.authoring-backup-20261201.local`. It contains sensitive configuration and
is not a deployment template: it mixed development WMS and production CMS/media
settings. Do not commit it, upload it wholesale or restore it over local dev.
The original user's untracked file was left untouched.

## Checks completed locally

- 37 tests passed with no skips: limiter privacy/configuration/cookies/error
  handling and denied-path effects; wholesale pricing, invited-only access,
  pending/lost/declined payment outcomes, email failures, browser retry guards;
  branded mail rendering; real local PostgreSQL pool startup/drain and Vercel
  waitUntil behavior; deferred diagnostic timing.
- TypeScript, targeted lint and production build passed. Full-repository lint
  was not used as a release assertion.
- Built app: home, login, forgot password, order lookup, admin login and public
  CMS settings/media reads returned 200; guest checkout returned 307 to login;
  invited-customer fixture checkout returned 200.
- Actual limiter HTTP server and disposable authenticated Redis: login accepted
  5 then denied the next; reset-email 3 then denied; checkout and lookup each
  5 then denied. Protected source actions produced zero downstream effects on
  denial. Actual Redis disconnect produced the temporary-unavailable response.
  Trusted Vercel header/cookie APIs and downstream denied-path effects were
  fixtures; HTTP loopback replaced production HTTPS. No live limiter was changed.

These are isolated checks, not live Vercel/WMS/payment/Resend delivery tests.
No real email, payment, customer account or order was created.

## Deployment sequence

1. Review/merge after the branch checks pass. VPR has not been deployed in this
   session. No new schema migrations are required by this PR.
2. Create `vpr-storefront` under the intended existing Vercel workspace, keep its
   Production deployment protected with Vercel Authentication **All Deployments**
   while authoring. Do not attach the customer-facing domain yet. Point Production
   at the existing Supabase production project and correct media storage. Maintain
   PAYLOAD_DB_PUSH=false. Use the same production PAYLOAD_SECRET for future
   releases so existing CMS sessions/data stay usable.
3. Use isolated database/services for Preview and local work. Never put the
   production CMS/media/email credentials into every Preview environment.
4. Inventory current production migration history before running anything.
   Apply only reviewed pending migrations. Prisma uses DIRECT_URL; Payload CLI
   uses PAYLOAD_DATABASE_URL. For Payload migration execution, supply its direct
   or session connection (not the transaction pooler); restore the runtime pooler
   value afterward. Do not assume the Prisma and CMS database are the same.
   Do not seed, schema-push, reset or restore development data over production.
5. Provision a unique limiter client in the existing Coolify limiter service:
   `id: vpr-production`, `store: vpr`, `environment: production`, fresh random
   token. Preserve LITTO clients and the existing stable key secret. Use a distinct
   client and environment for verification/preview. Adding clients requires the
   limiter service to load the updated configuration; coordinate its brief restart.
6. Configure Vercel server-only STOREFRONT_LIMITER_URL=https://limits.hq.team and
   the VPR token, initially STOREFRONT_LIMITER_ENABLED=false. Verify protected
   deployment, database reads/writes, GCS uploads and wholesale catalog ownership.
7. Enable the flag in Production and redeploy. Test ordinary and denied paths
   with isolated test clients first; ensure 401/403/503 or transport errors stop
   downstream effects. Validate actual Vercel trusted headers and secure cookies.
   Do not run password/email quota drills against real customer accounts.
8. Verify WMS store mapping, invitations/customer access, email sender/webhooks,
   gateway mode and production URLs. Do one controlled sandbox order, verify
   authoritative wholesale prices/free shipping, no duplicates, receipt and
   cancellation/void. Real merchant activation is a separate launch step.
9. At customer launch, configure DNS/HTTPS and canonical URLs, then change Vercel
   protection to allow the public storefront while retaining Payload CMS login.
   Whole-site Vercel protection also blocks unauthenticated WMS webhook calls;
   don't treat the protected authoring hostname as a live webhook receiver unless
   a deliberately configured bypass is in place.

Rollback the limiter flag only by an explicit operational choice: false removes
this protection. Application rollback does not require restoring the content DB.
