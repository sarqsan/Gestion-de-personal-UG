# Security Summary

Full-stack audit and hardening performed prior to Git push and Vercel production deployment.

## Scope Audited
- Backend HTTP server (`server.ts`) and API routes (`/api/push/send`, `/api/email/enviar-documento-cambio`, `/api/backups/status`)
- Firebase rules (`firestore.rules`) and execution environment fail-closed write shield (`src/firebase/config.ts`)
- Authentication, credential provisioning, and client storage (`src/services/seedService.ts`, `src/services/personasService.ts`, `src/services/rotacionService.ts`, `src/services/backupRestoreService.ts`, `src/services/pushNotificationService.ts`, `src/components/personal/*`, `src/pages/ConfiguracionPage.tsx`)
- Prohibited terminology removal (`SEGURIDAD` removed from all UI labels, alerts, Excel exports, comments, and tests; only legacy `'US_SEGURIDAD'` DB compatibility constant retained internally)
- Git & Vercel deployment hygiene (`.gitignore`, `.env.example`, `/public/assets/aistudio/`)

## Findings & Remediations

| Severity | Finding | Location | Status |
| :--- | :--- | :--- | :--- |
| **High** | Unauthenticated push notification relay & arbitrary notification URL/payload injection on `POST /api/push/send` | `server.ts`, `src/services/pushNotificationService.ts` | Fixed |
| **Medium** | First-access Firestore lock re-claim risk & unverified email admin `list` query on `/cuentas` | `firestore.rules` | Fixed |
| **Medium** | Single-recipient email header / attachment filename injection surface on `POST /api/email/enviar-documento-cambio` | `server.ts` | Fixed |
| **Medium** | Plaintext `password` field & unmasked personnel PII persisted in browser `localStorage` | `src/services/seedService.ts`, `src/services/personasService.ts`, `src/services/rotacionService.ts`, `src/services/backupRestoreService.ts`, `src/components/personal/WhatsAppModal.tsx`, `src/components/personal/GenerarEnlaceModal.tsx` | Fixed |
| **Low** | Unguarded destructive test-data re-seed button & `window.open` without `noopener` | `src/pages/ConfiguracionPage.tsx`, `src/components/personal/WhatsAppModal.tsx`, `src/components/personal/GenerarEnlaceModal.tsx` | Fixed |
| **Low** | Missing defensive HTTP headers (`COOP`, `Permissions-Policy`, `X-DNS-Prefetch-Control`, `nosniff`, `Referrer-Policy`) | `server.ts` | Fixed |
| **Info** | Temporary AI Studio preview screenshots stored under `public/assets/aistudio/` should be deleted or excluded before pushing to production Git | `public/assets/aistudio/` | Documented |

---

## PoC Verification

### 1. Unauthenticated Push Notification Relay & Arbitrary URL Injection (`POST /api/push/send`)
- **Vulnerability**: `POST /api/push/send` previously accepted requests with no authentication header, allowing any external caller to trigger push notifications or inject arbitrary external `url` values / oversized token batches.
- **PoC**:
  ```bash
  curl -X POST http://localhost:3000/api/push/send \
    -H "Content-Type: application/json" \
    -d '{"tokens":["..."],"title":"Phishing","body":"Click","url":"https://evil.example"}'
  ```
- **Remediation**:
  - Added `verifyFirebaseBearerToken` in `server.ts` validating Firebase ID tokens (`Authorization: Bearer <token>`) against Firebase Identity Toolkit `accounts:lookup`.
  - Updated `src/services/pushNotificationService.ts` to attach `await auth.currentUser.getIdToken()` on every `/api/push/send` call.
  - Enforced relative-only `url` (`startsWith('/') && !startsWith('//')`), `ALLOWED_LINK_TABS` allowlist, token count cap (`<= 200`), token length cap (`<= 512`), and payload length limits.
  - Verified unauthenticated requests return HTTP `401`.

### 2. First-Access Account Re-Claim & Unverified Admin `list` in Firestore Rules
- **Vulnerability**: `/auth_links/{firebaseUid}` and `/cuenta_auth_locks/{cuentaUid}` `create` rules lacked `keys().hasOnly(...)` schema validation and did not verify `requiereCambioCredenciales == true` on the target `/cuentas/{cuentaUid}` document. Additionally, `/cuentas` `list` allowed `ADMIN` matching on `email` without requiring `request.auth.token.email_verified == true`.
- **PoC**:
  An authenticated user with an unverified email matching an admin account, or a user attempting to write extra fields or re-claim an already-activated account (`requiereCambioCredenciales == false`), could bypass intended first-access constraints.
- **Remediation**:
  - Updated `firestore.rules` to enforce `request.resource.data.keys().hasOnly(...)` on `/auth_links` and `/cuenta_auth_locks` creation.
  - Enforced `get(/databases/$(database)/documents/cuentas/$(cuentaUid)).data.get('requiereCambioCredenciales', true) == true` before creating an auth lock.
  - Required `request.auth.token.email_verified == true` for `ADMIN` `list` lookups on `/cuentas`.

### 3. Gmail Proxy Recipient & Filename Sanitization (`POST /api/email/enviar-documento-cambio`)
- **Vulnerability**: Weak recipient checks could permit multi-recipient strings or control characters, and unsanitized `nombreArchivo` values could pass unexpected characters into MIME headers.
- **PoC**:
  Sending `destinatario: "victim@example.com, attacker@evil.com"` or `nombreArchivo: "../../test\r\n.xlsx"` in the JSON payload.
- **Remediation**:
  - Added strict single-email validation rejecting `, ; < > \ \r \n`, plus strict base64 validation and bounded subject/body/attachment sizes.
  - Sanitized `nombreArchivo` to `[a-zA-Z0-9._-]`, capped length, and ensured generic 500 error responses without leaking internal stack traces.

### 4. Plaintext Password & Personnel PII Persistence in `localStorage`
- **Vulnerability**: `seedService.ts`, `personasService.ts`, `rotacionService.ts`, and `backupRestoreService.ts` persisted `app_cached_personas` and `app_cached_cuentas` (including initial `password`) in `localStorage`, readable via browser storage or any XSS vector.
- **PoC**:
  Inspecting `localStorage.getItem('app_cached_personas')` or `localStorage.getItem('app_cached_cuentas')` in DevTools revealed full personnel records and plaintext initial passwords.
- **Remediation**:
  - Removed `password` property generation from `generateInitialMockCuentas` and stripped it on Firestore writes via `sanitizeCuentaForFirestore`, storing only salted SHA-256 hashes (`passwordHash`/`passwordSalt`).
  - Removed all `localStorage.setItem('app_cached_personas', ...)` and `localStorage.setItem('app_cached_cuentas', ...)` writes; personnel caches now stay strictly in-memory (`memoryPersonasCache`) and legacy storage keys are proactively purged.
  - Removed `cuenta?.password` fallback display from `WhatsAppModal.tsx` and `GenerarEnlaceModal.tsx`, and replaced `window.open(..., '_blank')` with `<a target="_blank" rel="noopener noreferrer">`.

### 5. Git & Vercel Production Readiness Notes
- **Environment Isolation**: `src/firebase/config.ts` enforces fail-closed write blocking (`WRITE BLOCKED — NON-PRODUCTION ENVIRONMENT`) in AI Studio previews and Node/tsx test runs, allowing Firestore writes solely on verified production browser hosts (`*.vercel.app` / custom production domain).
- **Vercel Deployment**: Note that Vercel deploys static/serverless builds (`vite build`) by default; if `/api/push/send` or `/api/email/enviar-documento-cambio` are used in Vercel production, ensure `server.ts` routes or equivalent Vercel Functions + `FCM_SERVER_KEY` / `VAPID_*` env vars are configured in Vercel Project Settings (otherwise client-side Firestore/Auth works standalone).
- **Git Hygiene**: Before committing and pushing to Git, remove the temporary preview screenshots in `public/assets/aistudio/` so they are not shipped to production static assets.
