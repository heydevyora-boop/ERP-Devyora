Updated files for outbound ERP→CRM sync fix

1. server/jobs/outboxWorker.mjs     (NEW) — background outbox drain
2. server/index.mjs                 — starts outbox worker on boot
3. server/services/integrationAdapter.mjs — treat HTTP 502/504 as unavailable
4. src/pages/SyncStatus.jsx         — full sync queues without blocking on drain
5. .env.example                     — EXTERNAL_ERP_* + outbox worker vars

Copy these paths into your project root (same relative paths).
Set EXTERNAL_ERP_API_BASE_URL and EXTERNAL_ERP_API_KEY, then restart the API.
