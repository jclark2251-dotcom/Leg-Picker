# Security Specification — Leg Picker Firestore Rules

## 1. Data Invariants
1. **Strict Ownership Isolation**: A user can only read, create, update, or delete their own `/users/{userId}` document and `/users/{userId}/bets/{betId}` documents when `request.auth.uid == userId` and `request.auth.token.email_verified == true`.
2. **Master Gate Parent Integrity**: A `/users/{userId}/bets/{betId}` document cannot be created unless the parent `/users/{userId}` document already exists, and `ownerId` matches `request.auth.uid`.
3. **Immutability & Temporal Integrity**: `ownerId`, `betId`, and `createdAt` cannot change after creation; `createdAt` must equal `request.time` on create and `updatedAt` must equal `request.time` on create and update.
4. **Strict Payload Boundaries**: Every string has bounded `.size()`, numeric ranges are checked (`stake >= 0`, `odds > 0`, `stakePct > 0 && stakePct <= 100`), `legs` is bounded `1..12` maps, and ghost/shadow fields are rejected via `hasOnly()`.

## 2. The "Dirty Dozen" Attack Payloads
1. Unauthenticated read of `/users/userA`.
2. Cross-user read of `/users/userA/bets/1001` signed in as `userB`.
3. Unverified email account (`email_verified: false`) attempting create on `/users/userA`.
4. Identity spoofing on create: `userB` creating `/users/userB/bets/1001` with `ownerId: "userA"`.
5. Shadow/ghost field injection on create: `/users/userA` with `{ ..., isAdmin: true }`.
6. Shadow field injection on update: `/users/userA/bets/1001` updating `{ status: "won", role: "admin" }`.
7. Parent bypass / orphaned write: creating `/users/userA/bets/1001` before `/users/userA` exists.
8. Oversized ID poisoning: document ID longer than 128 chars or containing invalid characters (`userA$bad`).
9. Oversized string DoW payload: `game` string > 80 chars or `displayName` > 80 chars.
10. Unbounded array poisoning: `legs` array empty (`[]`) or > 12 items or non-map first element (`["bad"]`).
11. Timestamp tampering: sending client timestamp (`createdAt: new Date(0)`) instead of `serverTimestamp()`, or changing `createdAt` on update.
12. Immutable field overwrite: attempting to change `ownerId` or `betId` during an update on `/users/userA/bets/1001`.
