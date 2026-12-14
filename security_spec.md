# Security Specification — Leg Picker Firestore Rules

## 1. Data Invariants
1. **Strict Ownership Isolation**: A user can only read, create, update, or delete their own `/users/{userId}` document and `/users/{userId}/bets/{betId}` documents when `request.auth != null`, `request.auth.token.email_verified == true`, and `request.auth.uid == userId`.
2. **Master Gate Parent Integrity**: A `/users/{userId}/bets/{betId}` document cannot be created or modified outside its owning user path, and `ownerId` matches `request.auth.uid`.
3. **Immutability & Temporal Integrity**: `ownerId`, `betId`, and `createdAt` cannot change after creation; `createdAt` must equal `request.time` on create and `updatedAt` must equal `request.time` on create and update.
4. **Strict Payload Boundaries**: Every string has bounded `.size()`, numeric ranges are checked (`stake >= 0`, `odds >= 0`, `stakePct > 0 && stakePct <= 100`), `legs` is bounded `1..12` maps, and ghost/shadow fields are rejected via `hasOnly()`.
5. **Shared Raw Data Cache Integrity**:
   - `/teamDay/{docId}`, `/schedules/{teamId}`, and `/boxscores/{eventId}` require a verified signed-in account (`request.auth != null && request.auth.token.email_verified == true`), disallow collection-wide `list` scraping (`allow list: if false`), enforce exact key matching (`hasAll` + `hasOnly`), bounded collection sizes (`roster <= 30`, `gamelogs <= 30`, `events <= 150`, `m <= 60`), and `updatedAt == request.time`.
   - `/boxscores/{eventId}` only permits permanent finished boxscores (`done == true`), bounds optional `margin` (`0 <= margin <= 200`), and is strictly immutable (`allow update: if false; allow delete: if false;`).
   - Client delete is disabled across all shared cache collections (`allow delete: if false`).
6. **Web Push Subscriptions & Server Notification State**:
   - `/users/{userId}/pushSubscriptions/{subId}` enforces strict owner-only access (`isOwner(userId)` + `ownerId == request.auth.uid`), validates HTTPS endpoint URLs against trusted browser push providers (`fcm.googleapis.com`, `push.apple.com`, `updates.push.services.mozilla.com`, `notify.windows.com`, etc., <= 1000 chars) and bounded `p256dh`/`auth` keys, enforces immutable `ownerId`/`subId`/`createdAt`, and rejects unexpected fields.
   - `/users/{userId}/notificationState/{stateId}` allows owner `get` only and denies all client writes (`allow create, update, delete: if false`) so deduplication state is written solely by the server worker.
   - `/systemState/{docId}` denies all client reads and writes (`allow read, write: if false`).

## 2. Adversarial Payloads Covered
1. Unauthenticated read of `/users/userA` or `/teamDay/2026-12-11_13`.
2. Cross-user read of `/users/userA/bets/1001` or `/users/userA/pushSubscriptions/sub_abc` signed in as `userB`.
3. Collection-wide `list` scrape on `/teamDay`, `/schedules`, or `/boxscores`.
4. Identity spoofing on create: `userB` creating `/users/userB/bets/1001` with `ownerId: "userA"`.
5. Shadow/ghost field injection on `/users/userA`, `/users/userA/pushSubscriptions/{subId}`, or `/teamDay/{docId}` (`{ ..., isAdmin: true }`).
6. Non-finished boxscore pollution: writing `/boxscores/401704921` with `done: false`.
7. Mutating an archived finished boxscore `/boxscores/401704921` via update or delete.
8. Oversized ID poisoning (`docId` > 128 chars or invalid chars like `bad$id`).
9. Oversized payload DoW (`roster.size() > 30`, `events.size() > 150`, `game.size() > 80`, `endpoint.size() > 1000`).
10. Unbounded array poisoning (`legs` empty or > 12 items).
11. Timestamp tampering (`updatedAt` != `request.time`).
12. Immutable field overwrite (`teamId`/`day` on `/teamDay` update or `ownerId`/`betId` on bet update).
13. Non-HTTPS push endpoint injection (`http://evil.local/push`) on `/users/userA/pushSubscriptions/{subId}`.
14. Client write attempt to `/users/userA/notificationState/worker` or `/systemState/cronWorkerLock`.
