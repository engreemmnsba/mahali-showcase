# Mahali (محلي) — Retail POS & Shop Management

![Mahali cover](docs/cover.jpg)

**A point-of-sale and shop-management app for small retail shops: sales, customer debts, expenses, staff permissions and a daily report, in one Arabic app that keeps working without internet.**

> العربية: [README.ar.md](README.ar.md)

> This repository is a showcase. The full source code is private and available on request for interviews. It holds a write-up and a few code samples taken from the real project.

## At a glance

| | |
|---|---|
| **What it is** | My own product: a POS and back-office app for small shops (formerly named «دفتري» / Daftari; the cover image still shows the old name) |
| **Platforms** | Android ([Google Play](https://play.google.com/store/apps/details?id=dev.rovira.mahali)), Web, Windows — one Flutter codebase, full Arabic (RTL) UI |
| **Backend** | Firebase Auth, Cloud Firestore with offline persistence, Firestore security rules, Cloud Functions v2 (Node.js) |
| **Sales** | Three payment types: cash, payment app, or debt linked to a customer account |
| **Security** | Roles (admin / employee) plus per-permission flags, enforced in Firestore rules, not only in the UI |
| **Tests** | 63 Firestore rules test cases (9 groups) run on the local Firebase emulator |
| **History** | Started as an app for one ice-cream shop, then rebuilt by me as a multi-tenant product (Mahali) |

**About the samples:** the code in [`samples/`](samples) comes from the single-shop codebase (v1.2.0) that Mahali grew from. The multi-tenant layer of the current product is not included in this showcase.

## The problem

Small shops often run on a paper notebook and a calculator. Sales and customer debts are written by hand, and at the end of the day someone adds everything up to know how much was sold and how much customers still owe. This is slow, easy to get wrong, and the owner never has a live picture of the shop's money. It also makes staff hard to manage: anyone with the notebook can change anything.

## What the app does

- **Point of sale.** Product buttons, a basket, a manual amount, and one of three payment types: cash, a payment app, or debt. A debt sale is linked to a customer and updates their balance automatically.
- **Customer accounts.** Each customer has a balance and a statement of debt sales and payments. A customer can be hidden only when their balance is zero.
- **Expenses and daily summary.** Expenses are recorded with a note. A daily view shows sales, collected cash, debt sales, repayments, expenses and the day's net.
- **Staff and permissions.** An admin creates staff accounts and gives each one separate permissions: view sales, view expenses, view accounts, edit sales, delete sales. An admin can disable an account at any time.
- **Activity log.** Sensitive actions (creating or deleting a sale, cancelling a payment) are written to a log that only the admin can read.
- **Daily report by email.** A Cloud Function sends the day's report by email, so the owner gets it without opening the app.
- **Works offline.** Sales are saved on the device right away and sync when the connection returns. The app shows what is still waiting and what the server rejected.
- **Forced updates.** The admin can block old app versions after a rules change or a bug fix that touches numbers.

## Architecture

```mermaid
flowchart LR
  subgraph App["Flutter app (Android · Web · Windows)"]
    UI[POS · Accounts · Expenses · Reports]
    SVC[Services<br/>WriteBatch per action]
    ST[SyncTracker<br/>pending · failures · offline]
    WC[WindowedCollection<br/>date-range loading]
    UG[UpdateGate]
    C[(Firestore offline cache)]
  end

  subgraph Firebase
    A[Firebase Auth]
    R{{"Security rules<br/>active profile + permission flags"}}
    DB[("Cloud Firestore<br/>sales · customers · customerTransactions<br/>expenses · activityLogs · settings")]
    F["Cloud Function sendReportEmail"]
  end
  E[Resend email API]

  UI --> SVC --> C
  SVC -- "WriteOp.committed" --> ST
  C -- sync --> R --> DB
  WC --> C
  UG -- "settings/app (live)" --> DB
  UI -- callable --> F --> E
  F --> DB
  A -. uid .-> R
```

## Engineering highlights

### 1. Rules that protect the money, not only the screens
- **Problem:** Staff use their own phones. If the rules only check "signed in", any Firebase account could write sales, change balances or make itself admin.
- **Decision:** Nothing is allowed unless the user has a profile in `users/{uid}` with `isActive == true`. Permissions are explicit flags checked by a `can(permission)` rule function. Sales must be created under the caller's own uid, with an amount between 0 and 1,000,000, a known payment type, and a customer when the type is debt. Sales and payments can only be soft-deleted, and only the delete fields may change. A payment can be cancelled once, so two devices can't reverse the same balance twice. Hard delete is denied for everyone, including the admin.
- **Result:** A modified client or a disabled employee is stopped by the server. A disabled user can still read their own profile, so the app knows to sign them out.

### 2. Offline sales with safe timestamps
- **Problem:** In a shop with weak internet, a sale must be saved immediately. But a phone's clock can be wrong or changed on purpose.
- **Decision:** The rules accept a device time (`createdAt`) only if it is not more than 10 minutes in the future and not older than 30 days, the longest time a sale may wait offline. If `serverCreatedAt` is present it must equal the server's request time.
- **Result:** A sale made offline 20 days ago still syncs. A sale back-dated 40 days, or dated in the future, is rejected. Both cases are covered by tests.

### 3. One debt sale = one atomic batch
- **Problem:** A debt sale touches three documents: the sale, the customer's balance, and the customer's statement. If one write fails, the books no longer agree.
- **Decision:** `SalesService` writes all three in one `WriteBatch` with `FieldValue.increment` for the balance. Deleting a debt sale soft-deletes the sale, gives the balance back and cancels the statement entry in one batch too. The rules check each write, and a rules test confirms that a batch with one forbidden part fails as a whole.
- **Result:** The customer's balance and statement always match the sales. The code comments note the bug this fixed: before, deleting and cancelling were two separate writes, and a failed second write left the debt on the statement.

### 4. A UI that doesn't wait for the network
- **Problem:** On mobile, `await batch.commit()` does not finish while offline, so the sale screen froze until the internet came back.
- **Decision:** Every write returns a `WriteOp` right after the local cache is updated. Its `committed` future goes to `SyncTracker`, which counts pending writes, records server rejections with a readable reason (permission denied, disabled account, and so on), detects offline mode from Firestore cache metadata, and also tracks writes left from a previous app session. Short grace periods stop the sync banner from flickering on every online sale.
- **Result:** The cashier keeps selling without waiting, and a rejected write is shown to the user instead of being lost silently.

### 5. Loading by date range instead of a fixed limit
- **Problem:** Loading "the last 400 sales" is wrong for reports: a busy week may need more, and an old date needs different data.
- **Decision:** `WindowedCollection` keeps one live listener from a start date until now, and widens it backwards when a screen asks for a longer period (week, month, 90 days). A single old day before the window is fetched once as a cached chunk (at most 8 chunks), failed fetches are retried after 30 seconds, and a generation counter drops results that arrive after a reset.
- **Result:** Reports load only the dates they need, and picking an old date doesn't turn the whole history into a live listener.

### 6. A safe daily-report email function
- **Problem:** A function that sends email on request can be abused to send spam to any address.
- **Decision:** `sendReportEmail` accepts only an active staff caller, and only recipients that are active staff emails or listed by the admin in `settings/shop.reportRecipients`. Each user has a daily limit of 20, counted in a Firestore transaction before sending, so parallel calls can't go over it. The day is computed in the shop's time zone. The Resend API key is a Firebase secret, and the app can't read or write the `rateLimits` collection.
- **Result:** The owner gets the report by email, and the function can't be turned into an open mail relay.

### 7. Forced and optional updates
- **Problem:** After a rules change or a fix to calculations, old app versions on staff phones are the biggest risk.
- **Decision:** `settings/app` holds `minBuild` and `latestBuild` and is readable even before sign-in. `UpdateGate` wraps the app, listens to it live, and shows a blocking screen below `minBuild` or a dismissible banner below `latestBuild`, with a download link per platform (web just reloads). The decision is a pure function, and an unknown build number never blocks.
- **Result:** The admin can stop old versions on every open device at once, without locking a shop by mistake.

### 8. Amounts typed the way people type them
- **Problem:** Cashiers type amounts with Arabic or Persian digits, and with `,` or `٫` as a decimal mark or a thousands separator.
- **Decision:** `parseAmount` normalises the digits, treats a comma as decimal only when one or two digits follow it, and rounds to 0.01.
- **Result:** `«١٢٫٥»`, `12,5` and `1,000` are all read correctly.

## Testing

- **Firestore rules:** 63 test cases in 9 groups (`mocha` + `@firebase/rules-unit-testing`) run on the local Firestore emulator. They cover privilege escalation, disabled and unknown accounts, sale validation and clock tampering, soft delete and edit permissions, customer balances, payment cancellation, full app batches, expenses, settings, the activity log, and the update policy.

## Tech stack

- **App:** Flutter / Dart, Provider, `intl`, `shared_preferences`, `share_plus`, `url_launcher`, `package_info_plus`
- **Backend:** Firebase Auth, Cloud Firestore, Firestore security rules, Cloud Functions v2 (Node.js), Resend
- **Testing:** Firebase Emulator Suite, `@firebase/rules-unit-testing`, mocha

## Code samples

Each file in [`samples/`](samples) is copied from the real project (single-shop version), with a short header added. Some files are trimmed. Test data and the email sender are replaced with neutral placeholders. Code comments are the original Arabic.

| File | Shows |
|---|---|
| [`firestore.rules`](samples/firestore.rules) | Active-profile and permission checks, sale and payment rules, time window, soft delete only |
| [`rules.test.js`](samples/rules.test.js) | Emulator test setup and 3 of the 9 test groups (sale creation, payment cancellation, app batches) |
| [`sendReportEmail.js`](samples/sendReportEmail.js) | Callable function: caller and recipient checks, transactional daily quota, secrets |
| [`sales_service.dart`](samples/sales_service.dart) | Debt sale and sale deletion as single atomic batches |
| [`sync_tracker.dart`](samples/sync_tracker.dart) | Non-blocking writes, pending count, server rejections, offline detection |
| [`windowed_collection.dart`](samples/windowed_collection.dart) | Date-range loading with a growing live window and cached old chunks |
| [`app_update_service.dart`](samples/app_update_service.dart) | Version policy and the forced / optional update decision |
| [`amount_parser.dart`](samples/amount_parser.dart) | Parsing amounts with Arabic digits and mixed separators |

## Status

Live on [Google Play](https://play.google.com/store/apps/details?id=dev.rovira.mahali), with Web and Windows builds.

## My role

I designed and built the whole product on my own: requirements with the first shop, data model, security rules and their tests, Cloud Functions, the Flutter app, offline behaviour, releases, and the rebuild into a multi-tenant product.

**Reem Mansour**, Full-Stack Software Engineer · reem.mns.ba@gmail.com
