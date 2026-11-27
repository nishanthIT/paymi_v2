# Paymi barcode lookup implementation and evidence — 13 November 2026

Implemented in the existing Expo/React Native application and Express/Prisma backend. This is source implementation and host validation; physical iOS/Android recognition, frame responsiveness and visual regression remain release checks. No deployment, production migration, account messages, or production data changes are part of this change. Existing unrelated edits in the working tree were retained.

**Existing architecture and baseline findings**

- Mobile: Expo 58.0.19, React Native 0.88, Expo Camera 58.0.12, Expo Router, React Query 5 and scoped AsyncStorage query persistence. Android uses native CameraX/ML Kit; iOS uses AVFoundation. No JS frame conversion pipeline exists.
- Scanner: EAN-13, EAN-8, UPC-A, UPC-E, Code 128 and Code 39; synchronous scan lock until the existing product/bundle/submission workflow finishes. The preview stays mounted, but removing the barcode callback disabled the analyzer and could rebuild native camera configuration.
- Previous barcode hook: `fetchQuery` with ten-minute freshness, seven-day global query retention/persistence. Fresh repeated lookups were already fast. A stale restored query waited for the network and React Query's online mode could pause it offline. This was not a separately budgeted, indexed catalogue store.
- Existing backend: authenticated catalogue endpoint, validated supermarket scope, checksum-aware string barcode aliases, ambiguous matches rejected with 409, exact matched case packaging retained. Barcode and packaging indexes existed; legacy Product.caseBarcode lacked an index. The OR across product fields and packaging generated a Product sequential scan even after adding that index.
- The barcode response exposes identity/RRP and a supplier `shops` array; the existing default product sheet does not consume that supplier array. Label and waste workflows consume RRP, while comparisons, pack options, tiers, offers and add-to-list validate through their existing endpoints. Search responses contain supplier price summaries.
- Product images already use Expo Image and URL fallback; lookup does not await decoding. Existing list mutations are persisted and resumed per account/shop. User lists, inventory, labels and unsynchronized changes must remain outside disposable cleanup.
- Baseline mobile checks: 154 tests passed and TypeScript passed. The benchmark explicitly includes the already-fast old memory/persisted-query path; no universal speedup is claimed.

**Implemented lookup and storage**

`native event → synchronous workflow gate → normalize key → 128-entry memory LRU → indexed device store → existing authenticated API`

Barcode normalization matches the backend: trim, validate GS1 length/checksum, canonicalize valid padded aliases to GTIN-14, and preserve arbitrary/invalid-checksum strings exactly. UPC-E is not guessed or expanded. Different unit and case identifiers remain separate cache entries even for the same product. Original scan spelling remains in label handoff and unknown-product submission.

Native persistence uses one lazily opened, dedicated Expo SQLite database (`paymi.product-identities.v1.db`). Web uses IndexedDB without SQLite WASM or new HTTP headers. Keys include user role, user id, shop id and normalized barcode. Remote requests deduplicate by session generation and key. Scope changes and logout revoke access synchronously; token expiry is checked even on memory hits. Old in-flight responses cannot populate the next context. No tokens or private supplier/inventory fields are stored. Partitioned shared identities can remain on disk across logout for reuse after a valid login.

Only allowlisted identity fields and compact image URL/filename metadata are stored. Monetary fields (including RRP), availability, stock, offers, supplier rows, binary images and signed/token-bearing image URLs are excluded. A successful network result reaches the caller without awaiting a disk write. Bounded deferred work coalesces usage writes; usage count reflects cache accesses rather than camera frames or a business audit.

Identity freshness defaults to 24 hours. An old identity returns immediately and refreshes in the background when online, with a 60-second retry backoff and request deduplication. Refresh never replaces the active scan's form. Disk writes reject older sync timestamps, and late local reads cannot overwrite newer memory results. Authoritative 404/403/409 responses invalidate the relevant stale lookup. There is no trusted backend product version/updatedAt, so no ETag/version-based freshness is invented.

Labels and waste explicitly request current online RRP. Offline they receive identity with absent monetary fields and use the existing editable form behavior. Comparison, pack/tier queries, bundle claims and list writes retain their existing validation. Known-offline bundle checks take their existing null/fallback path immediately, allowing existing paused list mutations to proceed without a doomed request.

Only search queries the user actually issues are retained (up to 20 compact identities per query). Online search continues returning the live response under its existing React Query TTL; an identical saved term can resolve offline. Search records never seed unverified barcode aliases, preventing a search result from bypassing the backend's ambiguity/case checks. Search result persistence and barcode persistence share the disposable storage budget. Old duplicate `product-barcode`/`product-search` query blobs are retired without changing the query cache buster or deleting paused mutations/business queries.

**Budget and eviction configuration**

| Setting | Default |
|---|---:|
| Persistent target | 25 MiB |
| Soft limit triggering asynchronous eviction | 40 MiB |
| Hard logical limit | 50 MiB |
| Global persistent entries across every account/shop/search | 20,000 |
| Maximum serialized record including overhead | 16 KiB |
| In-memory barcode entries | 128 |
| Deferred write/usage keys | 256 |
| Diagnostic samples per stage | 128 |

Persistent defaults live in `src/features/products/cache-store.ts`; TTL/memory settings live in `cache-policy.ts`. Store constructors accept a validated budget for testing/tuning. SQLite maintains transactional byte/row counters and an indexed retention score combining access time and frequency, capped at seven days of extra frequency protection so old popular items still age out. Cleanup targets only this cache, in small batches. No table scan occurs on an indexed read. Global quotas prevent accumulation by switching shops/accounts. Native `max_page_count` caps the main file at about 44 MiB, with reserve for WAL/SHM, bounded writes and checkpoints. Size counters are estimates; filesystem/native measurements remain necessary for final physical-space validation. Browser quotas may be lower, in which case cache writes fail open to the existing network result.

The benchmark's 2,080 synthetic records occupied 1,081,344 bytes after checkpoint (1,281,680 estimated bytes). Its sample record was 616 bytes at P50/P95. This is synthetic, not a measurement of the user's real catalogue. No entire catalogue download or image download is introduced. Existing image caches and permanent business storage are outside this budget.

Schema version 1 is initialized on demand. Malformed records are discarded individually. Confirmed SQLite corruption recreates only the dedicated disposable database once; permissions/disk-full errors and a newer schema do not trigger destructive reset. A downgraded app preserves an unsupported future schema and falls back to the backend.

**Backend changes and migration**

`20261113100000_product_barcode_lookup_index/migration.sql` adds an idempotent index on Product.caseBarcode. It was applied twice successfully in the isolated benchmark database. Production application remains a deployment step. On a large live catalogue, schedule index creation with the deployment's normal lock/maintenance policy.

Barcode resolution uses parameterized UNION branches over the indexed unit, legacy case and packaging identifiers, deduplicates product ids, and rejects ambiguity before loading supplier relations. Hydration is limited by primary key and rechecks the matching barcode. The public barcode endpoint selects only fields its response/price presenter uses. Authentication and shop authorization precede the resolver. `Server-Timing: barcode-db;dur=...` exposes pool/query/hydration duration without product or identity data.

This strategy adds one database round trip for successful lookups. Local benchmarks show lower total resolver time, but a deployment with substantial API-to-database RTT may see a different result. HTTP authentication/network time is excluded from the figures below. Production cold-scan latency must be measured before claiming an end-to-end remote improvement.

**Measured performance**

Host: Linux x64, Intel Core i7-13650HX, Node v24.21.0; SQLite 3.53.4 and PostgreSQL 18.6. Shared execution host, no representative phone. Timings are milliseconds, nearest-rank P50/P95. Mobile bridge, camera recognition, UI rendering and actual device process launch are excluded. Background work is drained outside timed foreground samples. Full raw methodology/results: [product cache benchmark](product-cache-benchmark.json).

| Host operation | Samples | P50 ms | P95 ms | Simulated remote calls |
|---|---:|---:|---:|---:|
| before: uncached remote lookup | 30 | 40.3127 | 40.5187 | 30 |
| before: fresh React Query memory hit | 1000 | 0.0040 | 0.0064 | 0 |
| before: stale React Query entry | 30 | 40.3700 | 40.4995 | 30 |
| before: restart with fresh persisted query | 100 | 0.0049 | 0.0066 | 0 |
| before: restart with stale persisted query | 30 | 40.3607 | 40.5582 | 30 |
| after: uncached local miss then remote | 30 | 40.4412 | 40.6847 | 30 |
| after: memory identity hit | 1000 | 0.0025 | 0.0086 | 0 |
| after: indexed SQLite identity hit | 500 | 0.0190 | 0.0264 | 0 |
| after: restarted SQLite connection and first identity lookup | 100 | 0.1696 | 0.2175 | 0 |
| after: offline indexed identity hit | 100 | 0.0186 | 0.0228 | 0 |
| after: stale identity returned before background refresh | 30 | 0.1632 | 0.1878 | 30 |
| after: 25 concurrent requests for one uncached barcode | 20 | 41.5908 | 41.8004 | 20 |

The 40 ms remote wait is deliberately simulated; it is not a measured API/network latency. Both first-scan paths still require the network; the new path adds a small local miss cost. Fresh memory P95 is not universally improved. The material change is immediate local identity retrieval after prior query freshness expires and while offline.

The full Prisma benchmark uses 50,000 synthetic products, 12,500 packaging rows, 100,000 supplier rows and 100 measured samples per path, with exact public response parity assertions:

| Resolver input | Before P50 / P95 ms | After P50 / P95 ms |
|---|---:|---:|
| unit-49996 | 7.012 / 7.916 | 1.670 / 2.487 |
| case-49996 | 7.134 / 16.069 | 1.454 / 2.520 |
| pack-case-49996 | 7.741 / 12.505 | 1.468 / 2.044 |
| unknown | 6.034 / 13.396 | 0.117 / 0.261 |

[Full resolver results](backend-resolver-benchmark.json), [candidate query plans](backend-barcode-benchmark.json), [additional 10,000-row SQLite measurements](sqlite-store-benchmark.json).

**Validation and scope of evidence**

- Mobile suite: 187/187 passed, including cache unit/integration tests, real SQLite corruption/restart/schema/eviction tests and scanner screen handlers with native services mocked. TypeScript, targeted ESLint and diff whitespace checks passed.
- Backend suite: 395 passed, 1 skipped, no failures with `MAIL_TRANSPORT=smtp` and a guarded disposable PostgreSQL database. The skipped test is the optional injected-latency employee workflow. A first run exposed the environment selecting HTTPS mail instead of the test's mocked SMTP; rerunning with the intended test transport passed. Barcode route/unit tests also passed 8/8 independently.
- Real Chromium 150 IndexedDB verification passed read/write, usage counts, old-write rejection, isolation, eviction, scoped deletion and reload persistence without runtime errors. [Evidence](browser-cache-verification.json).
- Expo Android, iOS and web exports succeeded. A new native binary is required for Expo SQLite; an OTA-only rollout to binaries without the module is insufficient.
- Scanner tests execute cached/network flows, duplicate events before render, intentional repeats, close/error recovery and label/report/waste/expiry/compare routes. They verify the callback remains installed and format settings remain stable. Product/bundle/submission sheets, overlay/styles, navigation source and app.json match their earlier source. [Source parity evidence](ui-source-parity.json). This is not a claim of full device visual/functional parity.
- First/second scan, concurrent distinct requests, restart, offline, unknown code, delayed remote request, corruption, quotas/eviction, account/shop changes, remote update/deletion, price freshness, burst sessions, large caches and schema downgrade are covered by the tests/benchmarks. Permanent data and paused mutations survive disposable-cache cleanup. Real lighting/motion/thermal behavior, native upgrade installation and multi-month use are not simulated as proven results.

**Changed files**

| Files | Purpose |
|---|---|
| `src/features/products/barcode.ts`, `cache-policy.ts`, `lookup-engine.ts` | Safe keys, minimal identity projection, bounded LRU, deduplication and stale refresh |
| `src/features/products/cache-store.ts`, `persistent-store.native.ts`, `persistent-store.web.ts`, `persistent-store.ts` | Indexed persistence, schema/recovery, usage, quota and eviction |
| `src/features/products/cache-session.ts`, `product-cache.ts`, `search-cache.ts` | Session boundaries, connectivity, API adapter, diagnostics and offline searched identities |
| `src/features/scanner/scan-gate.ts`, `performance.ts`, `src/app/(app)/scanner.tsx` | Keep analyzer installed, preserve gate/repeats, separate stage timing and cached-spinner behavior |
| `src/features/lists/api.ts`, `hooks/use-product-search.ts`, `src/features/labels/catalogue.ts` | Route existing entry points through cache and retain live RRP requirements |
| `src/contexts/AuthContext.tsx`, `src/features/supermarkets/scope.ts`, `src/app/_layout.tsx` | Revoke/partition cache access and retire redundant query persistence without discarding user mutations |
| `package.json`, `package-lock.json` | Add compatible Expo SQLite 58.0.17; no dependency-wide upgrade |
| New `product-cache-store`, `product-lookup-engine`, `scanner-session`, `scanner-workflows` tests; `tests/auth-routing.test.mjs`; `tests/browser/product-cache.e2e.mjs` | Cache, integration, scanner and preserved-query-mutation regressions |
| `scripts/benchmark-product-cache.mjs`, `docs/performance/*` | Reproducible host comparison, raw evidence and this report |
| Backend `src/services/productBarcodes.js`, `cataloguePresentation.js`, `supplierPricing.js`, `src/controller/addProduct.js` | Indexed candidate resolution, minimal projection, unchanged price presentation and timing |
| Backend `prisma/schema.prisma`, new index migration | Additive legacy case index |
| Backend `tests/barcodeLookup.unit.test.js`, `tests/barcodeLookup.test.js`, `scripts/benchmarkBarcodeQueries.js`, `scripts/benchmarkBarcodeResolver.js` | SQL safety, response/auth parity and measured query/resolver performance |

**Reproduction and remaining release checks**

Run mobile `npm test`, `node node_modules/typescript/bin/tsc --noEmit`, and `node --import ./scripts/register-ts-hook.mjs scripts/benchmark-product-cache.mjs`. Browser verification accepts `PAYMI_PLAYWRIGHT_MODULE` pointing to an installed `playwright-core` module and `/usr/bin/chromium` (or `PAYMI_CHROMIUM`). Run backend tests only with a disposable local `TEST_DATABASE_URL`, plus `MAIL_TRANSPORT=smtp`. The full resolver benchmark requires its own database named `paymi_barcode_benchmark_test` and resets it; never point it at application data. No production connection string is in the evidence.

Before release, build/install iOS and Android binaries, apply the backend index migration through normal deployment, and measure cold launch, warmed launch and repeat scans with the same printed codes/lighting/distances on representative supported devices (at least 100 samples each). Report device/OS, P50/P95 detection, cache lookup and event-to-visible-product separately. Use `scannerTimings.snapshot()` and `productCacheDiagnostics()` for bounded diagnostics; camera-ready/resume-to-event includes human positioning and native delivery and must not be described as pure recognition time. Confirm visual parity for every scanner intent and offline queued-list replay after account/shop switches.

The installed Expo Camera implementation suppresses completely identical event payloads for 500 ms internally and does not expose that throttle or Android analyzer resolution through a supported public option. No additional cooldown, preview resolution hack, private native patch or camera-reset behavior was added. Existing autofocus behavior is retained. References checked before implementation: [required Expo 57 docs](https://docs.expo.dev/versions/v57.0.0/), [installed SDK 58 Camera](https://docs.expo.dev/versions/v58.0.0/sdk/camera/), [SDK 58 SQLite](https://docs.expo.dev/versions/v58.0.0/sdk/sqlite/).
