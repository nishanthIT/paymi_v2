# Paymi local-first implementation

## Missing supplier prices

Supplier prices of zero (including zero offers/tiers) represent unavailable data. The mobile comparison engine ranks positive finite prices only. A zero offer falls back to a positive regular price; a positive tier remains comparable when the single price is unknown, without inventing savings. Saved online/offline comparisons apply the same rule. Pending local list items store null prices rather than zero. Lists, Collect Mode, product/search cards, employee list views and PDFs display **Price unavailable**; explicit bundle free items still display **Free**. PDF estimates with missing amounts say **priced items only**. No historical records or local outboxes are deleted.

Backend cheapest-shop selection uses the same rule for list additions (including outbox replay), price tiers, pack options and bundle checks. If every supplier price is unavailable, the existing Unknown Shop association keeps the item listable with a null displayed price; RRP is not substituted for supplier cost. Existing deliberate supplier selections remain preserved. No database migration is required.

Validation: 278 mobile tests, TypeScript, targeted lint, iOS/Android/web exports, and 20 backend pricing/list-sync tests passed. The authenticated disposable-database test verifies zero-versus-positive supplier assignment, zero offers, all-missing fallback and idempotent replay. The development backend was restarted; these changes have not been deployed to production.

## Follow-up: actual navigation crash and confirmed barcode misses

The reported `CacheStorageScreen` crash was caused by importing `useIsFocused` from `@react-navigation/native`. The installed Expo Router 58 stack uses its own navigation context and exports `useIsFocused` from `expo-router`; the screen now uses that hook. A regression executes the screen with the Expo Router provider surface and rejects use of the unrelated navigation hook. Product rows, list data and render callbacks are memoized; progress subscriptions select only the phase and background changes no longer refetch every previously viewed page.

An apparent product 404 is now confirmed using the existing authenticated identity-search API before returning an unknown result. Only an exact normalized unit/case alias can recover a product, and it goes through the normal local persistence path. Fuzzy matches cannot substitute another product; ambiguous results and failed/malformed confirmations remain errors. Both requests share the existing 30-second budget. Explicit server requests carry a freshness query parameter to avoid a device/proxy returning a previously cached HTTP miss. SQLite remains the product cache and local hits make no request. Development-only `Paymi barcode lookup` logs contain the scanned value, local/server source, result category and error status, without tokens/account data or response payloads.

The running Expo manifest and served iOS bundle were checked: the LAN address is `192.168.1.119`, and the bundle contains the corrected router hook and lookup confirmation. Read-only controller checks found `5000166014793` through both barcode lookup and search. No actual phone lookup response was captured in this follow-up, so the specific cause of the phone's false miss remains unconfirmed; these checks must not be described as a successful phone scan. All 274 mobile tests, TypeScript and targeted lint passed, including the navigation crash, stable list rows, false-miss recovery, ambiguous matches, failed confirmation and existing offline/list workflows.

## Barcode miss correction and cache inspector — 27 November 2026

Barcode `5000166014793` is present in the configured database as **Pedigree Adult Wet Dog Food Original In Loaf Can — 400 g**. Both its original EAN and padded GTIN resolve through the current backend. The previous mobile adapter treated every HTTP 404 (including a missing API route) and a malformed 200 response as an absent product. It also returned an absent result for a deletion/change racing a successful lookup. Those cases now produce retryable errors; only the explicit `PRODUCT_NOT_FOUND` response (or the previous backend's exact JSON `Product not found.` message) opens the existing submission form. Local keys remain normalized, but the fallback request preserves the original scanned value for compatibility with older servers.

**Profile → Cache storage** reads the current account/shop's native SQLite or browser IndexedDB. It shows committed product count, download/completion/error state, native database allocation, locally searchable product names and unit/case barcodes, and bounded alphabetical pages. Search checks indexed normalized aliases before full-text matching. Resume/check-for-updates uses the existing incremental download, retaining saved products and the cursor. The separate authenticated `/api/catalog/status` request supplies an optional visible catalog total with the same pending-product permissions as sync. It runs only while inspecting the cache; scans and app startup do not wait for it. Download messages remain inside this safe-area screen, not at the top of the main interface. Names are browsed without loading images or shop prices.

Verification: 270 mobile tests, TypeScript, targeted lint, iOS/Android/web exports, 18 authenticated backend integration tests, and a Chromium IndexedDB persistence/offline/pagination check passed. Both native binding simulations cover the reported barcode missing from a partial download, one server fallback, persistence, and a reopened offline lookup. A read-only verification using the configured database, actual barcode controller and mobile SQLite implementation found the product, committed it, reopened the database and completed 20 offline scans with **zero server calls**. Host lookup P95 was 0.236 ms; this is not a physical-device latency measurement. See backend `docs/evidence/barcode-cache-verification-2026-11-27.json` and `scripts/verifyBarcodeCache.mjs`.

The local development backend has been restarted with these routes. The public deployment still returned 404 for `/api/catalog/status`; its barcode route returned 401 without authentication. Deploy the matching backend before publishing this mobile build. No additional database migration or data deletion is needed for this follow-up. Physical-phone confirmation remains separate from the host/native-binding tests above.

## Analysis before implementation

The audit covered the Expo app (`paymi_v2`), Express/Prisma/PostgreSQL backend (`product-A-backend`), and Vite admin application (`fornt-end-save`). Existing uncommitted features and source changes were preserved.

| Workflow | Existing behavior and bottleneck | Implemented behavior |
| --- | --- | --- |
| Startup | `AuthProvider` awaited `/auth/me`, then `/supermarkets`, before mounting navigation. The API interceptor enforces a minimum 45-second request timeout. An offline fallback therefore still waited for network failure. A 600 ms splash exit followed restoration. | Restore the identity and shop directory from device storage, retaining local token expiry/identity checks. Render navigation, then validate access online. Splash exit is 120 ms. Inspect potentially large legacy cache data after rendering. |
| Query restoration | A whole AsyncStorage React Query blob included list data and paused mutations. Restoration resumed mutations and invalidated all queries, causing another launch request burst. | SQLite/IndexedDB restores lists independently. Future query snapshots exclude product and list data. Other existing query caches and price-report mutation behavior remain intact. No blanket post-restore invalidation. |
| Barcode lookup | A prior indexed cache stored only identities, with a 20,000-entry/50 MB eviction budget. It omitted prices and only held products already scanned/searched. | A separate catalog stores one public product payload plus indexed unit/case/packaging aliases, sizes, categories, and image URLs. Pricing is requested separately when needed. No catalog LRU eviction. Local barcode lookup runs first; misses use the existing API and are saved locally. |
| Catalog changes | Product had no general update version. Prisma controllers, raw supplier import SQL, packaging edits, and price tiers could all change product presentation. No client deletion feed existed. | Database triggers maintain a compact per-product revision and permanent tombstones. A transactional shared revision counter prevents readers passing an uncommitted lower revision. `/api/catalog/sync` reads revision and product data in one repeatable-read snapshot. |
| Shopping lists | Reads waited for the server. Optimistic changes lived in memory until the query persister's throttled write. Retrying create/add/toggle requests after a lost response could duplicate or invert a change. | Local list/item snapshots and an outbox commit in a durable database. Stable operation IDs and server receipts make uncertain-response retries safe. New list/item IDs map to server IDs before dependent operations replay. |
| Product deletion | The old delete handler removed list items and price reports before deleting the product; a later FK failure could leave partial deletion. | The existing endpoint and new bulk cleanup use transactional, protected deletion. List references and historical/operational references are retained. Database protection also covers direct product deletion. |
| Images | Existing `ProductImage` already used `expo-image` memory/disk caching and recycling keys in virtualized views. | Reused. Catalog sync never downloads image bytes; images load when their views need them. |

Mobile baseline before implementation: **200 tests passed; TypeScript passed**. Existing admin TypeScript errors were present in AddProduct, Chat, and Shops before this work.

## Storage and sync contracts

Native databases are separate: `paymi.catalog.v1.db` is a disposable server replica; `paymi.shopping-lists.v1.db` contains business data and pending edits and is never evicted or silently recreated. Browser equivalents use IndexedDB, avoiding SQLite WASM/SharedArrayBuffer deployment requirements. AsyncStorage remains appropriate for small preferences and existing unrelated caches, not the catalog or list outbox.

The Play Store/App Store package contains application code and UI assets, **not a populated catalog or shopping-list database**. SQLite creates empty databases in the app's private persistent storage at runtime. After the user first opens the installed app and signs in, the worker downloads catalog pages in the background while the interface stays usable. Downloads resume from the last saved cursor; subsequent sessions fetch incremental changes. Product image files are not part of this download. Downloaded data increases device storage after installation, independently of the store download size. `.easignore` excludes local database files and their SQLite sidecars from build uploads; Android production already uses an App Bundle. Final store download sizes must be measured from release builds in the store consoles, not inferred from repository or database size.

Catalog aliases are scoped to the authenticated identity and selected shop. Checksum-valid GTIN aliases share an indexed key; collisions across products produce the existing ambiguity error. The FTS index supports bounded product search. Native catalog reads use a separate WAL connection so scans see committed pages while synchronization writes continue. The catalog persists product identity only; supplier prices, RRP, offers, bundles, image blobs, credentials, supplier provenance, and private retail inventory are excluded. Separate short-lived offline pricing snapshots can be saved after an explicit price request.

`GET /api/catalog/sync?cursor=0&limit=50&projection=identity` returns ordered `changes`, `nextCursor`, `hasMore`, and `visibility`. Each change contains `productId`, a decimal-string `version`, `deleted`, and optional product data. A page and cursor commit atomically. Interrupted downloads resume from the last committed page; subsequent launches fetch only changes. Visibility changes and an incompatible cursor reset the relevant replica and request a new baseline. Tombstones win over unversioned late barcode responses. An older scanned identity can be migrated on demand only when no authoritative row exists; a known deleted or renamed identity cannot be supplied by the old cache.

The worker starts after first paint, yields between bounded pages, and runs on foreground/reconnect and a periodic foreground timer. This is background work relative to the UI, **not guaranteed execution while the OS suspends or terminates the app**. Deleted products disappear on the next successful synchronization. A brand-new installation needs an initial online download before all products and list details are available offline.

Usage is coalesced locally and persisted separately from catalog payloads. `POST /api/catalog/usage` uploads batches; acknowledgement only removes timestamps included in that batch, preserving scans during the upload. List writes also update central usage. Pre-existing products start their observation period at migration time, so missing historical telemetry is never treated as proof of inactivity.

Product identity scanning/searching does not fetch prices. Comparison, pack/tier selection, and add-time bundle checks use the existing pricing APIs on demand; recent pricing snapshots are a dated offline fallback, not the authoritative online price. Labels/waste explicitly request RRP only in their valuation flows. The identity catalog cannot override pricing received from these APIs.

The scan/add prompt and normal search cards show product identity and add controls without price or availability messages. Pack and tier queries start only when the user opens **Pack options**; cached query data cannot surface prices before that choice. Existing variant selection, quantity tiers, urgent/stock controls and add-time bundle prompts remain available.

New local list items have no supplier IDs until the existing outbox receives a server assignment. They remain visible in All shops across offline retries and restarts, without a temporary shop group or price warning. The backend selects the lowest positive price; if every stocking supplier lacks pricing, it retains a real in-stock supplier with a null price. Only products with no stocking supplier use the historical database placeholder, presented as Other items. Resolved missing prices display **No price**; explicit free bundle items remain Free. No migration is required for this presentation and assignment change.

List synchronization uses `POST /api/lists/sync/operations`. Existing business handlers, subscription rules, ownership, tracked-list access, shop membership, and permission middleware execute inside the write/receipt transaction. Socket events are emitted after commit. Retries use the same operation ID, bounded exponential backoff and jitter. Quantity changes carry their base quantity to detect conflicting device edits; boolean edits express a desired state. Rejected changes remain stored and visible for retry/review. Successful replay returns fresh snapshots rather than permanently retaining stale full-list snapshots in receipts. Reconnect refresh and bounded detail prefetch recover missed socket events and prepare lists for offline use.

Legacy paused list mutations predate idempotency and may already have committed remotely. They are copied into a durable review queue and removed from automatic replay, with a visible notice. This avoids silently duplicating old adds or dropping their records. Do not clear that queue without reviewing the original operation status.

## Admin cleanup

The admin Products page and navigation link to an ADMIN-only unused-products page. It supports 30/60/90/180 days and a custom period, search, pagination, selection, protected-row explanations, and a concrete deletion review. The server rechecks age and references inside the deletion transaction and returns deleted IDs plus skipped reasons, including products that became recently used or protected after selection.

Routes: `GET /api/admin/products/unused` and `POST /api/admin/products/unused/bulk-delete`. Deleted identities have a retained audit snapshot and cannot be reused through direct insert/offline replay. Product images are not part of catalog replication or bulk file deletion.

## Measurements and reproduction

Raw evidence lives beside this document:

- `local-first-benchmark.json` / `local-first-benchmark.log`: real host SQLite, 10,000 products with packaging, three supplier prices for most records, and indexed aliases; initial import, incremental update, database size, lookup/search, and reopen timings.
- `local-lists-benchmark.json`: 100 lists × 100 items; previous whole-cache JSON parsing versus indexed detail loading, durable writes, and database size.
- `local-first-tests.log`, `local-first-lint.log`, `local-first-export.log`: mobile validation.

The initial host benchmark recorded barcode lookup P95 **0.023 ms**, title search P95 **1.493 ms**, a 100-product update P95 **9.693 ms**, and approximately **15.6 MB** for 10,000 products. List detail lookup P95 was **0.343 ms** and durable list mutation P95 **0.392 ms**. These are host measurements; the scripts can update the raw values. The list SQLite database is larger than its unindexed JSON payload (4.98 MB versus 3.74 MB), trading index/transaction overhead for selective reads and durable operations.

Startup figures in the benchmark are **dependency simulations**, not observed native launch times: they compare the removed sequential network gates and splash delay with local restore. The user's reported 10+ seconds was not reproduced on a physical release device here. An under-two-second usable startup cannot be certified from Node or an Expo export. `startupDiagnostics()` records JS-module-to-ready time; use native launch traces as well to measure the complete process-start-to-interactive interval.

Run from `paymi_v2`:

```sh
npm test
node node_modules/typescript/bin/tsc --noEmit
node --import ./scripts/register-ts-hook.mjs scripts/benchmark-local-first.mjs
node --import ./scripts/register-ts-hook.mjs scripts/benchmark-local-lists.mjs
CI=1 EXPO_OFFLINE=1 node node_modules/expo/bin/cli export --platform all --output-dir /tmp/paymi-local-first-export
```

## Rollout and device acceptance

Apply the backend migrations **before deploying the new mobile build**:

1. `20261122120000_local_first_catalog` adds revisions, usage, protection, and deletion tracking; its initial seed establishes the baseline catalog and observation age.
2. `20261122120000_local_list_sync` adds durable idempotency receipts.

Run migrations through the existing deployment process against a backed-up database. On 27 November, the user explicitly authorized applying the three local-first migrations; they committed after a private full backup, with existing product/list/supplier counts unchanged. The production backend code still needs deployment. A native build with Expo SQLite is required; an OTA cannot add a missing native module. Existing shopping-list outboxes must be retained across rollback/upgrade.

Before release, measure cold/warm startup on representative supported Android and iOS release builds, camera-event-to-product rendering, storage at production catalog size, and page-sync latency over realistic links. Verify airplane-mode restart, offline list create/add/edit/remove and dependent IDs, app termination during a local commit, response loss after a committed server operation, account/shop switching, concurrent shared-list edits, revoked access, and central bulk deletion followed by reconnect. Keep both P50 and P95 and record device/OS/build; do not substitute host benchmark values for these device results.

Expo references checked before native changes: [required SDK 57 reference](https://docs.expo.dev/versions/v57.0.0/), [SQLite](https://docs.expo.dev/versions/v57.0.0/sdk/sqlite/), and [SplashScreen](https://docs.expo.dev/versions/v57.0.0/sdk/splash-screen/). The project already uses SDK 58; no SDK upgrade was performed for this work.

## Follow-up: strict local reads (24–25 November 2026)

Removed the remaining `requireLive` barcode bypass. Saved product hits now return from the indexed database without invoking the server or network loading indicator, including waste and label workflows. The full catalog download now runs before usage telemetry; failed telemetry cannot prevent preparing the device for offline scans. Download state remains available internally for diagnostics. Browser evidence in `catalog-offline-browser.json` confirms zero requests for a saved product, one request for a missing product, persistence across reload, offline reads, and tombstone removal.

Saved list overview/detail reads no longer start a server refresh. The background worker, explicit refresh, and socket events own synchronization. Mutations commit to the local outbox first. Pack variants, quantity tiers, and bundle checks resolve from catalog data; a complete product with no available suppliers does not cause a fallback request. Missing pack/tier and comparison responses are durably cached within the originating account. Comparison supplements respect tombstones and dated offers; full catalog records supersede them. New-product submission responses are cached immediately.

Barcode responses now include a separate canonical `catalogProduct` alongside the unchanged scanned `data`. A case scan displays the selected case but stores canonical unit/case pricing, preventing a later unit scan from inheriting case prices. Older servers use the existing product-by-ID endpoint to obtain canonical data on a first case miss. The catalog feed's revision ordering explicitly uses the numeric database column; sorting its text alias had skipped/repeated rows in sufficiently large initial downloads.

The final mobile regression suite passes **239 tests**, TypeScript passes, and lint has zero errors (one existing chat hook warning). Chromium also verifies upgrading the existing IndexedDB catalog and indexed pack-variant lookup. The latest host benchmark records 10,000 products imported in **997.5 ms**, cached barcode lookup P95 **0.026 ms**, and a **15,781,888-byte** database. These remain host measurements, not phone startup or camera-to-render measurements.

All three Expo platform exports pass. Backend verification includes **11 passing HTTP/PostgreSQL tests** using disposable local databases: create/add/move replay, desired purchased state, concurrent quantity conflict with rollback, team tracking/revocation, account restrictions, canonical case pricing, and catalog visibility. The separate catalog integration suite verifies paged bootstrap, incremental changes, protected deletion, and tombstones. Reproduction commands are `TEST_DATABASE_URL=<disposable-local-test-db> npm run test:local-first:http` and `TEST_DATABASE_URL=<disposable-local-test-db> npm run test:catalog-sync` from `product-A-backend`; the HTTP suite resets that test database. Raw results are in `product-A-backend/docs/evidence/local-first-http-tests-2026-11-25.log` and `catalog-integration-2026-11-25.json`.

The configured remote backend returned **404 / `Cannot GET /api/catalog/sync`** during an unauthenticated, read-only deployment check. Evidence: `product-A-backend/docs/evidence/catalog-route-deployment-2026-11-24.json`. This is a concrete rollout dependency: the complete catalog cannot download from that deployment until the new route and database migrations are installed. No production deployment or data mutation was performed.

These are source changes in the mobile Expo application. The separate browser admin application still has its own server-backed scan workflows. Full offline availability requires the updated app plus deployed backend catalog endpoints/migrations and a completed initial download; per-scan caching alone cannot preload products the device has never downloaded.

## Quiet download UI (26 November 2026)

Removed the global catalog preparing/download-paused/retry banner and the routine list-sync banner. These were outside the screen safe area and could overlap the iPhone status bar. Catalog and list workers still start automatically after first open/sign-in, resume saved downloads, and retry on reconnect/foreground and their timers. No product download screen or notification is shown. Rejected list edits and preserved legacy changes remain reviewable within the Shopping Lists content, below its safe-area header; routine pending edits show no notice. Downloads cannot start before the installed app is opened and an authenticated session is available.


## Identity-only download and bounded lookup correction (26 November 2026)

The latest user requirement supersedes the earlier full-pricing catalog design: background synchronization, barcode lookup, and search now use `projection=identity`. The backend selects product and packaging metadata without joining supplier prices, tiers or bundles. Existing full endpoints remain compatible. SQLite schema v2 and IndexedDB v3 remove previously cached price payloads while retaining identities, aliases, tombstones and sync cursors.

The scanner no longer waits for a second canonical-price request or a durable write behind background sync. Local open/read and legacy migration waits are bounded; misses make one lean server request with a seven-second whole-request deadline, covering stalled token-storage interceptors as well as the network. The result is shown while its save completes; a bounded recent-results cache avoids repeated requests during pending/failed cache writes. Search uses the same local-first strategy and saves misses asynchronously. An unchanged product arriving in the initial download advances its version without rebuilding barcode/search indexes. Updated identities and deletions still apply normally.

A concrete development configuration error was also found: `EXPO_PUBLIC_LOCAL_IP` was `92.168.1.119`, while the computer's Wi-Fi address was verified as `192.168.1.119`. The local `.env` was corrected. No server was listening on configured port 3000 at inspection. Start the backend and restart/reload Expo to pick up the changed environment before testing uncached products on the phone; the phone must be able to reach that LAN address. No production backend was started or deployed by this change.

Validation: 252 mobile tests pass, including unresolved database-open/read/legacy/write promises, repeated scans during a blocked write, whole-request timeout during a stalled interceptor, identity migration, no reindexing of unchanged products, and local-first search. Twelve real HTTP/PostgreSQL integration tests pass; the lean catalog/barcode/ID/search endpoints still respond while supplier-pricing tables are locked. Chromium verifies an existing catalog upgrade, saved offline scans, one request per miss, reload persistence, and tombstones. Device camera-to-prompt latency remains unmeasured.

## iOS/Android cursor repair and live verification (27 November 2026)

The seven-second foreground deadline above was shorter than the measured remote database authentication/lookup path. Misses now have a finite 30-second whole-request deadline, and search does not automatically repeat failed lookups. Cached hits still make zero requests. LAN access uses the connected network state, not the result of a public-internet probe. The backend uses a shared warmed connection pool and one-query identity barcode hydration, with a separate bounded request allowance for background catalog pagination.

Expo's iOS SQLite driver binds text as NUL-terminated strings. The old NUL-delimited sync metadata keys therefore collided with the numeric cursor and could stop download after the first page. Native SQLite schema v3 stores visibility/completion in `catalog_sync_state`, separately from the cursor. Upgrading resets only sync metadata once, preserving cached products, indexes, usage and tombstones. Android uses explicit-length binding; both native binding behaviors are regression-tested, including upgrade, successive pages and reopening. IndexedDB does not need this repair.

The connected iPhone made successive requests through committed cursor 8250 after the fix. The worker reads each cursor from SQLite and advances only after its preceding page commits, confirming saved local progress. The full 74,349-product download was not observed completing. Downloads run quietly while the app is active and resume from committed progress after returning; they do not run as an iOS/Android OS background task after termination. Evidence: `product-A-backend/docs/evidence/iphone-catalog-progress-2026-11-27.json`.

The actual store also passed a live-service host verification: 500 identity records downloaded, database closed/reopened, 20 offline scans with zero HTTP calls and successful local search. This is not a physical-device timing benchmark. Product payloads exclude prices and image bytes. DEV-only `await globalThis.__PAYMI_PRODUCT_CACHE_DIAGNOSTICS__()` reports scoped counts/cursor/completion/hit/miss/error counters without identifiers or a visible banner.

Final validation: 264 mobile tests, TypeScript, targeted lint, and iOS/Android/web exports pass. The configured database passes local-first readiness with no missing objects and unchanged counts: 74,349 products, 14,474 packaging rows, 27,158 supplier rows, 101 lists, 3,418 items. Production `/api/catalog/sync` still returns 404; deploy the backend before releasing the matching mobile update. Physical Android airplane-mode scanning and device startup timing remain unverified.
