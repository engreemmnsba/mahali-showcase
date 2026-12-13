# Mahali (محلي) — Multi-Tenant POS & Shop Management

![Mahali cover](docs/cover.png)

**A point-of-sale and shop-management product for small retail shops. Any shop owner can sign up and get their own shop, with data isolated from every other shop, on Android, Web and Windows.**

> العربية: [README.ar.md](README.ar.md)

> This repository is a showcase. The full source code is private and available on request for interviews. It holds a write-up and a few code samples taken from the real project.

<p align="center">
  <img src="docs/screens/point-of-sale.png" width="260" alt="Point of sale">
  &nbsp;&nbsp;
  <img src="docs/screens/daily-summary.png" width="260" alt="Daily summary">
</p>

## At a glance

| | |
|---|---|
| **What it is** | My own product: POS, customer debts, expenses, staff permissions and daily reports for small shops (formerly named «دفتري» / Daftari; the cover still shows that name) |
| **Platforms** | Android ([Google Play](https://play.google.com/store/apps/details?id=dev.rovira.mahali)), Web, Windows. One Flutter codebase, full Arabic (RTL) UI |
| **Tenancy** | Every shop's data lives under `shops/{shopId}/...`. Membership and permissions are stored per shop in `shops/{shopId}/members/{uid}` |
| **Backend** | Firebase Auth (with custom claims), Cloud Firestore, Firestore security rules, Cloud Functions v2 (Node.js), Firebase Storage for shop logos |
| **Sign-up** | Self-service shop registration through a Cloud Function, plus a client-side path that the rules also allow |
| **Shop lifecycle** | New shops must start as `trial` (15 days). Only the platform admin can change a shop's status |
| **Tests** | An emulator test with 117 rule checks in 9 groups, focused on cross-shop isolation and per-shop permissions |
| **History** | Started as an app for one ice-cream shop, then rebuilt by me as a multi-tenant product, with a migration for the existing data |

## The problem

Small shops often run on a paper notebook and a calculator. Sales and customer debts are written by hand, and at the end of the day someone adds everything up. It is slow, easy to get wrong, and the owner never has a live picture of the shop's money.

The first version of the app solved this for one shop. To serve more shops, I could either deploy a separate copy for each one, or turn the app into one product where every shop is a tenant. I chose the second option. That meant every rule, query and screen had to stay safe when shop A and shop B share the same database.

## What the product does

- **Point of sale.** Product buttons, a basket, a manual amount, and three payment types: cash, a payment app, or debt linked to a customer account.
- **Customers, expenses and daily summary.** Customer balances and statements, expenses, and a daily view of sales, collected cash, debt sales, repayments and expenses. The daily report can be saved or sent by email.
- **Staff per shop.** The shop admin adds staff and gives each one their own permissions in that shop: view sales, view expenses, view accounts, edit sales, delete sales. A cashier with no view permission sees only their own sales.
- **Self-service sign-up.** A new owner creates an account and a shop from the app and starts a 15-day trial.
- **Shop branding.** Each shop sets its own display name and logo.
- **Platform admin.** I manage shop status (trial, active, suspended) and platform settings from a separate admin area.

## Architecture

```mermaid
flowchart LR
  subgraph App["Flutter app (Android · Web · Windows)"]
    UI[POS · Accounts · Expenses · Reports · Staff]
    REG[Sign-up]
  end

  subgraph Firebase
    A["Firebase Auth<br/>claims: shops{shopId: role}, admin"]
    RULES{{"Security rules<br/>membership docs = source of truth"}}
    subgraph DB["Cloud Firestore"]
      U["users/{uid}<br/>shops index"]
      S["shops/{shopId}<br/>ownerId · status · trialEndsAt"]
      M["shops/{shopId}/members/{uid}<br/>role · isActive · permissions"]
      D["shops/{shopId}/sales · customers ·<br/>customerTransactions · expenses · ..."]
      MIG["_migration/status<br/>inMaintenance"]
    end
    F1["registerShop"]
    F2["onUserShopClaimsWrite<br/>syncUserShopClaims"]
    F3["migrateToMultiShop<br/>verifyMultiShopMigration"]
  end

  UI --> RULES --> D
  REG -- callable --> F1 --> S & M & U
  REG -. "fallback: one client batch" .-> RULES
  U -- trigger --> F2 --> A
  F3 --> MIG
  F3 --> D
```

## Engineering highlights

### 1. Per-shop membership as the source of truth
- **Problem:** One user can belong to more than one shop, with a different role in each. A shop admin must never reach another shop's data or staff.
- **Decision:** Access is decided by `shops/{shopId}/members/{uid}` (role, `isActive`, permissions), plus the shop's `ownerId`, who is always admin. The `users/{uid}.shops` map is only an index for the app. Global `role` or `permissions` fields on `users` grant nothing. Every permission check is `can(shopId, field)`, so disabling or limiting someone in one shop does not affect them in another. A cashier can read only sales stamped with their own uid, and every new sale or transaction must carry the writer's real uid (`createdBy`).
- **Result:** A shop admin manages only their own shop's staff and can't edit or remove the owner. Only the platform admin can read other people's `users` profiles. Staff lists come from `members`.

### 2. Custom claims, without trusting stale tokens
- **Problem:** Custom claims are convenient, but a token can be up to an hour old. A user who was just removed from a shop could still carry that shop in their claims.
- **Decision:** `onUserShopClaimsWrite` (a Firestore trigger on `users/{uid}`) and the `syncUserShopClaims` callable copy the shops map into a `shops` claim. The callable lets a shop admin sync a staff member right after a change, so the app can refresh the token at once. The map is filtered to valid roles to keep the claim small, and the platform `admin` claim is kept. For shop access, the rules read membership documents and use the token only for the platform admin flag.
- **Result:** The app gets fast role information from the token, while access decisions in the rules always use current data.

### 3. Staff changes that stay consistent
- **Problem:** Adding, promoting or removing a staff member touches two places: the shop's membership document and the user's shops index. If they disagree, the app and the rules see different things.
- **Decision:** The rules use `getAfter()` and `existsAfter()` to check both writes in the same batch. When a shop admin creates a user, the role in `users/{uid}.shops` must match the new membership document. Removing someone requires deleting the membership and the shop key together. The admin may change only their own shop's key (`shopsEditFor`) and no other field.
- **Result:** A half-applied staff change is rejected as a whole. The isolation test covers matching, mismatching and cross-shop attempts.

### 4. Self-service registration, with a fallback
- **Problem:** New owners should sign up without me, and a new shop must not be able to give itself a free unlimited plan.
- **Decision:** `registerShop` is a public callable. It validates the input, rejects an email that already exists, creates the Auth user, then writes the shop (`status: 'trial'`, 15 days), its settings, the owner's membership and the users index in one batch. If anything fails after the Auth user is created, it deletes that user. The same creation can also be done from the client in one batch, and the rules check it: the shop must be owned by the caller, must be `trial`, and its trial must end within 16 days (15 plus a margin for the device clock).
- **Result:** Registration works through the function, and also when Cloud Functions aren't available. Either way, a shop can't start as `active` or with a 60-day trial. Both cases are tested.

### 5. Shop lifecycle controlled by the platform
- **Problem:** Trials and suspensions mean nothing if a shop admin can change them.
- **Decision:** A shop admin can update only `displayName` and `logoUrl`, and `status`, `trialStartedAt` and `trialEndsAt` must stay unchanged. Only the platform admin (an `admin` claim, or a UID listed in `settings/platform`) can change the lifecycle. The email-report function also refuses to send for a suspended shop.
- **Result:** Moving a shop between trial, active and suspended is a platform decision, enforced on the server.

### 6. Migrating live single-shop data with a maintenance mode
- **Problem:** The original shop already had real data in root collections (`/sales`, `/customers`, ...). Moving it while staff kept selling could lose or split records.
- **Decision:** `migrateToMultiShop` (platform admin only) needs either `dryRun: true` or `confirm: true`. For a real run it turns on `_migration/status.inMaintenance`, and every shop path in the rules checks `notInMaintenance()`, so clients can't write during the move. It copies each collection into `shops/{shopId}/...` with the same document IDs, skips documents that already exist, marks the old ones `isMigrated`, and never deletes the root data. Writes go in batches of at most 500. Maintenance is turned off in a `finally` block, and `verifyMultiShopMigration` compares root and shop counts. After the move, the old root collections are closed in the rules.
- **Result:** The migration can be planned with a dry run, re-run safely and checked afterwards, and no client can write half-way through it.

### 7. Offline-first sales (from the first version)
- **Problem:** Shops with weak internet must keep selling.
- **Decision:** Writes return as soon as the local cache is updated. `SyncTracker` counts pending writes, shows server rejections with a readable reason, and detects offline mode from Firestore cache metadata.
- **Result:** The cashier never waits for the network, and rejected writes are shown instead of being lost.

## Testing

`scripts/multishop_isolation_test.mjs` runs on the local Firestore emulator with `@firebase/rules-unit-testing`. It seeds three demo shops and users with different roles, then runs **117 checks in 9 groups**:

1. Data isolation between shops (10)
2. Staff privacy (8)
3. Escalation across shops (9)
4. Self-edit limits (6)
5. Staff management batches (13)
6. Disabled members and per-shop permissions (15)
7. Shop creation and the trial rule (5)
8. Staff privacy inside one shop (19)
9. Supplier debts (32)

## Tech stack

- **App:** Flutter / Dart, Provider, `intl`, `image_picker`, `firebase_storage`, `connectivity_plus`, `share_plus`, `url_launcher`
- **Backend:** Firebase Auth with custom claims, Cloud Firestore, Firestore security rules, Cloud Functions v2 (Node.js)
- **Testing:** Firebase Emulator Suite, `@firebase/rules-unit-testing`

## Code samples

The files in [`samples/`](samples) come from the current multi-tenant version, except the two marked below. Each file has a short header added. Some files are trimmed. The platform admin UID, the test project ID and the test emails are replaced with placeholders. Code comments are the original Arabic.

| File | Shows |
|---|---|
| [`firestore.rules`](samples/firestore.rules) | Membership helpers, `can(shopId, field)`, lifecycle and trial rules, members, sales, maintenance guard |
| [`multishop_isolation_test.mjs`](samples/multishop_isolation_test.mjs) | Emulator setup and 4 of the 9 groups (isolation, escalation, staff management, shop creation) |
| [`register_shop.js`](samples/register_shop.js) | Self-service registration in one batch, with Auth rollback |
| [`sync_shop_claims.js`](samples/sync_shop_claims.js) | Trigger and callable that sync shop membership to custom claims |
| [`migrate_to_multishop.js`](samples/migrate_to_multishop.js) | Dry run, maintenance mode, idempotent copy in batches of 500 |
| [`sync_tracker.dart`](samples/sync_tracker.dart) | Non-blocking writes, pending count, server rejections, offline detection *(earlier single-shop version)* |
| [`amount_parser.dart`](samples/amount_parser.dart) | Parsing amounts with Arabic digits and mixed separators *(earlier single-shop version)* |

## Status

On [Google Play](https://play.google.com/store/apps/details?id=dev.rovira.mahali), with Web and Windows builds.

## My role

I designed and built the whole product on my own: requirements with the first shop, the single-shop version, the multi-tenant data model and rules, Cloud Functions, the data migration, the isolation tests, the Flutter app, and releases.

**Reem Mansour**, Full-Stack Software Engineer · reem.mns.ba@gmail.com
