# Acceptance assertion map

This maps all 160 required scenarios in [the accepted specification](spec/acceptance.md) to concrete assertions. Test-title ranges are not evidence by themselves. Each row identifies the behavior actually asserted and the boundary of that evidence. Source/test links refer to the source checkout at the revision recorded in the validation report. Standalone snapshots contain built runtime and documentation and do not include those source/test files.

This document inventories assertions. Passing runs, revision, platform, filesystem, timing measurements, and capacity measurements belong in the release verification report. An assertion covering one fault model does not prove every hardware failure, network filesystem, or harness integration. No power-loss test or live model/terminal integration is claimed.

The audit added targeted assertions where broad titles had hidden missing cases. The operation suite was run directly with 29 passing tests. The route-rebinding, active-stop, lost-event lifecycle, and in-flight deadline refinements were also run directly. Other suite execution results must be taken from the complete release run rather than inferred from this source inventory.

## Evidence levels

- `O`: Pure operation transitions, plus explicitly labeled SQLite/public-API receipt and isolation cases. Every exercised result is checked against its published schema.
- `E`: SQLite engine tests with controlled clocks/jitter and injected bounded delivery callbacks unless a real command is named.
- `D`: Delivery boundary tests using real child commands or exhaustive structured-output interpretation.
- `P`: SQLite persistence tests, including independent processes, SIGKILL, a real SQLite page-cap error, and explicit post-commit fault injection.
- `Q`: Engine process-crash/ownership tests and deliberate backup rollback.
- `J`: JSON profile, schema inventory, and validation tests.
- `F`: Foundation review regressions for reserved storage paths, transaction budgets, timestamps, and malformed manifest bytes.
- `C`: Spawned CLI and programmatic client tests. A helper-only assertion is identified explicitly.
- `T`: SDK page traversal through real SQLite, with explicit read-count and storage-failure instrumentation where named.
- `V`: Spawned traversal CLI tests and separately identified output-writer tests with controlled Writable streams.

No automatic mapping treats an ID embedded in a title as proof. The catalog below gives exact titles and source files for the short references.

## Instance and addressing

| Scenario | Tests | Asserted behavior and evidence boundary |
| --- | --- | --- |
| A01 | [P01](../tests/persistence.test.mjs#L14), [O27](../packages/core/test/operations.test.mjs#L794), [F01](../packages/core/test/foundation-review.test.mjs#L32), [F02](../packages/core/test/foundation-review.test.mjs#L48) | SQLite instance reopen and repeated creation retain identity/settings with no engine. |
| A02 | [P01](../tests/persistence.test.mjs#L14), [F01](../packages/core/test/foundation-review.test.mjs#L32), [F02](../packages/core/test/foundation-review.test.mjs#L48), [F03](../packages/core/test/foundation-review.test.mjs#L67) | Separate processes receive SIGKILL at initialization-record, storage, and manifest boundaries. Exact creation recovers. |
| A03 | [P01](../tests/persistence.test.mjs#L14) | A manifest with a different instance ID fails. The original remains readable. |
| A04 | [O01](../packages/core/test/operations.test.mjs#L18) | Repeated inbox creation preserves original registration order and changed focus. |
| A05 | [P03](../tests/persistence.test.mjs#L47) | Eight separate concurrent creators produce exactly one created result. |
| A06 | [O02](../packages/core/test/operations.test.mjs#L37), [O03](../packages/core/test/operations.test.mjs#L52) | Unknown-recipient rejection remains terminal after inbox creation and partial-send retry. |
| A07 | [O21](../packages/core/test/operations.test.mjs#L581), [P02](../tests/persistence.test.mjs#L35), [C03](../packages/cli/test/cli.test.mjs#L121) | Send/list/get work with a stopped engine and no recipient process. No presence/agent execution is simulated. |
| A08 | [O01](../packages/core/test/operations.test.mjs#L18) | Duplicate recipient IDs produce one accepted position and item. |
| A09 | [O24](../packages/core/test/operations.test.mjs#L711) | Inventory pagination captures a bound. Later inbox registration stays out of the captured announcement. |
| A10 | [O27](../packages/core/test/operations.test.mjs#L794) | Two SQLite locations use identical inbox/message IDs and preserve independent content and deletion. |
| A11 | [C06](../packages/cli/test/cli.test.mjs#L230), [C14](../packages/cli/test/cli.test.mjs#L564) | An invalid explicit selector returns an error even with a valid configured selection. No fallback creation occurs. |
| A12 | [O05](../packages/core/test/operations.test.mjs#L111), [O25](../packages/core/test/operations.test.mjs#L729) | One explicit instance context reads/mutates multiple inboxes. There is no terminal-binding or role test double. |

## Sending, identity, and replies

| Scenario | Tests | Asserted behavior and evidence boundary |
| --- | --- | --- |
| S01 | [C03](../packages/cli/test/cli.test.mjs#L121), [P02](../tests/persistence.test.mjs#L35) | Text and structured bodies round-trip through CLI/API. Process-crash evidence proves accepted structured content persists. |
| S02 | [P02](../tests/persistence.test.mjs#L35) | SIGKILL after acceptance, before response/signaling. Same identity recovers one item and its original body. |
| S03 | [P03](../tests/persistence.test.mjs#L47) | Eight independent processes send one intent and receive the same acceptance position. |
| S04 | [P03](../tests/persistence.test.mjs#L47) | Two conflicting processes bind exactly one intent. The other returns `INTENT_CONFLICT`. |
| S05 | [O03](../packages/core/test/operations.test.mjs#L52) | Controlled per-recipient availability hook yields accepted/rejected/unresolved. This is an adapter-boundary injection, not a real remote partition. |
| S06 | [O03](../packages/core/test/operations.test.mjs#L52) | Recovery progresses only the unresolved recipient. Acceptance, deletion, and rejection remain fixed. |
| S07 | [O05](../packages/core/test/operations.test.mjs#L111) | Deleting one copy then replaying the send preserves deletion and the other recipient. |
| S08 | [O05](../packages/core/test/operations.test.mjs#L111) | Read/archive/suppress changes and acceptance order survive same-intent send retry. |
| S09 | [P02](../tests/persistence.test.mjs#L35) | The killed process returns no response. Original message identity recovers acceptance. |
| S10 | [P08](../tests/persistence.test.mjs#L137) | A paused separate send has absent status, then commits. Absence does not cancel or reject it. |
| S11 | [P09](../tests/persistence.test.mjs#L150) | Injected response loss after a real commit returns unknown plus a status-query cue. Replay finds one accepted item. |
| S12 | [O04](../packages/core/test/operations.test.mjs#L80) | Tightened body/recipient limits do not invalidate terminal outcomes. New oversize work is refused. |
| S13 | [O04](../packages/core/test/operations.test.mjs#L80) | Tightened limits preserve accepted recipients and leave unresolved recipients with explicit `LIMIT_EXCEEDED` evidence. |
| S14 | [O06](../packages/core/test/operations.test.mjs#L140), [J01](../tests/json-schema.test.mjs#L10) | Recipient order, object order, number spelling, and negative zero preserve canonical intent. |
| S15 | [O06](../packages/core/test/operations.test.mjs#L140), [J01](../tests/json-schema.test.mjs#L10) | Body array, reply route, and bypass changes conflict. Canonical Unicode inequality is tested separately at the digest boundary. |
| S16 | [J01](../tests/json-schema.test.mjs#L10), [J03](../tests/json-schema.test.mjs#L37), [O04](../packages/core/test/operations.test.mjs#L80), [C08](../packages/cli/test/cli.test.mjs#L299), [F09](../packages/core/test/foundation-review.test.mjs#L217) | Strict JSON/API values, unsafe numbers, malformed envelopes, quiet+bypass, and oversized new bodies fail before acceptance. |
| S17 | [O06](../packages/core/test/operations.test.mjs#L140), [J01](../tests/json-schema.test.mjs#L10) | Negative zero and zero have identical digests and accepted replay results. |
| S18 | [O25](../packages/core/test/operations.test.mjs#L729) | Identical content under distinct IDs yields separately retained messages. |
| S19 | [O07](../packages/core/test/operations.test.mjs#L164), [C15](../packages/cli/test/cli.test.mjs#L590) | Explicit return destination wins over sender, sender is fallback, and senderless messages have no inferred return route. |
| S20 | [O07](../packages/core/test/operations.test.mjs#L164) | `NO_REPLY_DESTINATION` is explicit and creates no reply. |
| S21 | [O25](../packages/core/test/operations.test.mjs#L729) | Deleting an original copy leaves its reply and the other original recipient copy retrievable. |
| S22 | [O07](../packages/core/test/operations.test.mjs#L164) | A reply targeting an unknown declared return inbox receives ordinary recipient rejection. |
| S23 | [O07](../packages/core/test/operations.test.mjs#L164), [O25](../packages/core/test/operations.test.mjs#L729) | Reply resolution returns one destination. Successful reply preserves original unread state and other recipients. |
| S24 | [O05](../packages/core/test/operations.test.mjs#L111), [O23](../packages/core/test/operations.test.mjs#L677) | Send status and mutation receipts contain no body before or after deletion. All-recipient deletion removes the body marker from retained state. |

## Inbox state and mutations

| Scenario | Tests | Asserted behavior and evidence boundary |
| --- | --- | --- |
| I01 | [O08](../packages/core/test/operations.test.mjs#L191), [C03](../packages/cli/test/cli.test.mjs#L121) | Get/list leave read state, placement, controls, and internal progress unchanged. |
| I02 | [P04](../tests/persistence.test.mjs#L68) | A read mutation survives process kill after commit and fresh reopen. A kill inside its transaction rolls back. |
| I03 | [O08](../packages/core/test/operations.test.mjs#L191), [O12](../packages/core/test/operations.test.mjs#L312) | Read and unread archive/restore paths preserve read state. Unread restore creates the new base generation. |
| I04 | [O05](../packages/core/test/operations.test.mjs#L111) | Deleting a selected recipient leaves another copy intact and no public undelete path is exposed. |
| I05 | [P03](../tests/persistence.test.mjs#L47) | Independent concurrent read and placement writes both survive. |
| I06 | [P10](../tests/persistence.test.mjs#L161) | Competing same-field mutations produce a definite receipt revision order matching retained state. |
| I07 | [O21](../packages/core/test/operations.test.mjs#L581), [C09](../packages/cli/test/cli.test.mjs#L314) | Old mark-unread/read receipts replay without applying their state after a newer mutation. |
| I08 | [O21](../packages/core/test/operations.test.mjs#L581), [O22](../packages/core/test/operations.test.mjs#L633), [O28](../packages/core/test/operations.test.mjs#L810) | Old suppression, focus, route configuration, and instance settings receipts cannot restore obsolete state. |
| I09 | [O21](../packages/core/test/operations.test.mjs#L581) | Changed values and changed selected IDs under one request ID both conflict without alternate effects. |
| I10 | [O09](../packages/core/test/operations.test.mjs#L215), [O22](../packages/core/test/operations.test.mjs#L633) | Stale revisions fail before changes. Durable terminal failures replay even once the requested revision exists. |
| I11 | [O09](../packages/core/test/operations.test.mjs#L215) | A missing item in a selected set leaves every known selected item's fields/revision unchanged. |
| I12 | [O10](../packages/core/test/operations.test.mjs#L236), [O12](../packages/core/test/operations.test.mjs#L312) | Already-satisfied field changes return `changed=false` without new revisions or generations. |
| I13 | [O25](../packages/core/test/operations.test.mjs#L729) | A deterministic list/delete/get interleaving returns `MESSAGE_NOT_FOUND`. The earlier list remains a valid observation. |
| I14 | [O10](../packages/core/test/operations.test.mjs#L236) | Known-deleted items accept no-op deletion with terminal revision checks. Unknown IDs fail. |
| I15 | [O23](../packages/core/test/operations.test.mjs#L677), [F06](../packages/core/test/foundation-review.test.mjs#L143) | Expired postponement and deletion replay after content removal return historical receipts. |
| I16 | [P06](../tests/persistence.test.mjs#L93) | A real SQLite page-cap failure travels through public send as `STORAGE_FULL`/noEffect. Prior accepted content survives. The host disk is not filled. |

## Listing and pagination

| Scenario | Tests | Asserted behavior and evidence boundary |
| --- | --- | --- |
| L01 | [P03](../tests/persistence.test.mjs#L47), [O13](../packages/core/test/operations.test.mjs#L349) | Concurrent accepts have unique positions. Ordered pagination reads those immutable positions. |
| L02 | [O29](../packages/core/test/operations.test.mjs#L841) | Every page adds another message, yet the scan terminates at the original bound. A new scan sees arrivals. |
| L03 | [O13](../packages/core/test/operations.test.mjs#L349), [O29](../packages/core/test/operations.test.mjs#L841) | Read/archive/delete changes between pages affect live membership while scans progress. |
| L04 | [O13](../packages/core/test/operations.test.mjs#L349) | Restoring an item behind a completed cursor is discovered by a new scan. |
| L05 | [O13](../packages/core/test/operations.test.mjs#L349), [O29](../packages/core/test/operations.test.mjs#L841) | Filtered-empty pages still advance and terminate. |
| L06 | [O14](../packages/core/test/operations.test.mjs#L376), [O18](../packages/core/test/operations.test.mjs#L508) | Cursor scope, instance secret, filters, explicit limit, tampering, and lowered maximum all fail explicitly when incompatible. |
| L07 | [O14](../packages/core/test/operations.test.mjs#L376) | Large body content is absent from metadata pages. Requested page bounds are enforced. |
| L08 | [E28](../packages/core/test/engine.test.mjs#L739) | Pruning between attempt pages reports `historyTruncated` and a terminal retained-history boundary. |
| L09 | [O15](../packages/core/test/operations.test.mjs#L409), [E03](../packages/core/test/engine.test.mjs#L115), [C11](../packages/cli/test/cli.test.mjs#L379) | Exact notice membership excludes 150 quiet items, ordinary work, old not-due bypass, and later arrivals. CLI cue execution is also tested. |
| L10 | [E03](../packages/core/test/engine.test.mjs#L115) | After submission advances due time, notice inspection still returns covered members. |
| L11 | [O16](../packages/core/test/operations.test.mjs#L433) | Read/archive/suppress/rearm changes remain visible through current metadata without applying old generation progress. |
| L12 | [O16](../packages/core/test/operations.test.mjs#L433), [E03](../packages/core/test/engine.test.mjs#L115) | Deleting all covered items returns an empty valid page while historical `coveredCount` remains. |
| L13 | [O17](../packages/core/test/operations.test.mjs#L468), [O14](../packages/core/test/operations.test.mjs#L376) | Unknown/pruned/wrong-inbox notices fail. Conflicting cursor context/selector fails `CURSOR_INVALID`. Cross-instance cursor signatures are independently tested. |
| L14 | [O17](../packages/core/test/operations.test.mjs#L468) | Configured default page size and explicit larger size paginate exact coverage, inherit notice selection, and preserve the captured maximum. |
| L15 | [O17](../packages/core/test/operations.test.mjs#L468) | Coverage pruning before an otherwise empty final page raises `NOTICE_UNAVAILABLE` instead of false completion. |
| L16 | [E24](../packages/core/test/engine.test.mjs#L597), [Q01](../tests/engine-process.test.mjs#L12) | Active action replacement, settled reopen, process restart, and count pruning preserve or remove exact membership with its attempt record. |
| L17 | [H01](../packages/core/test/notification-history.test.mjs#L17), [H02](../packages/core/test/notification-history.test.mjs#L76), [H04](../packages/core/test/notification-history.test.mjs#L188) | Real engine admissions capture multiple members and exclude later arrivals and interleaved nonmembers. Active/settled history survives state changes, rearming, and route replacement. |
| L18 | [H02](../packages/core/test/notification-history.test.mjs#L76), [H03](../packages/core/test/notification-history.test.mjs#L166) | Deleted-message attempts remain queryable after reopening SQLite. Unknown IDs and another inbox return ordinary empty pages without bodies. |
| L19 | [H04](../packages/core/test/notification-history.test.mjs#L188), [H05](../packages/core/test/notification-history.test.mjs#L227), [C16](../packages/cli/test/cli.test.mjs#L426), [H07](../packages/core/test/notification-history.test.mjs#L294) | Cursor-only and explicit-same continuations agree. Changed/added selectors fail CURSOR_INVALID. Empty intermediate pages progress and exclude new admissions. Unfiltered cursors retain the original empty-filter shape. Coverage access is limited to the current candidate page, with none on unfiltered scans. |
| L20 | [H06](../packages/core/test/notification-history.test.mjs#L251) | Global earliest position differs from the first match. Pruning during a filtered scan preserves the old bound while reporting the new inbox-wide boundary and truncation on empty/terminal pages. |
| L21 | [C16](../packages/cli/test/cli.test.mjs#L426), [C17](../packages/cli/test/cli.test.mjs#L517), [C05](../packages/cli/test/cli.test.mjs#L195), [C12](../packages/cli/test/cli.test.mjs#L542), [H08](../packages/core/test/notification-history.test.mjs#L355) | Convenience flags, JSON, and API return equivalent attempts. Published schema/help expose one optional identifier. Duplicate, mixed, null, malformed, and array inputs fail. Existing selected mutations/status still accept repeated IDs. Missing-inbox/limit precedence and cursor-validation precedence are preserved. |
| L22 | [T01](../packages/core/test/pagination.test.mjs#L14), [T02](../packages/core/test/pagination.test.mjs#L36), [V01](../packages/cli/test/pagination.test.mjs#L18) | The exact red/read then blue/unread limit-one case yields empty then matching pages. Instrumented store reads prove construction and early break do not fetch extra pages; the caller-owned store remains usable. |
| L23 | [T03](../packages/core/test/pagination.test.mjs#L69), [T06](../packages/core/test/pagination.test.mjs#L163), [T07](../packages/core/test/pagination.test.mjs#L195), [V02](../packages/cli/test/pagination.test.mjs#L63) | New arrivals stay outside the original upper bound and live read changes produce empty pages. Inbox/attempt envelopes retain metadata. Real pruning between helper advances changes the inbox-wide retention boundary on a terminal empty page. |
| L24 | [T05](../packages/core/test/pagination.test.mjs#L121), [T08](../packages/core/test/pagination.test.mjs#L225), [T09](../packages/core/test/pagination.test.mjs#L261), [T10](../packages/core/test/pagination.test.mjs#L276), [T11](../packages/core/test/pagination.test.mjs#L297), [T12](../packages/core/test/pagination.test.mjs#L331), [V03](../packages/cli/test/pagination.test.mjs#L117), [V07](../packages/cli/test/pagination.test.mjs#L263) | Caller input/context/options and yielded-envelope edits cannot redirect an active scan. Invalid options and non-list operations fail before storage access. First/later cursor, storage, and lost-notice failures are yielded unchanged once. Retryable storage failure is not retried. The writer preserves earlier pages and error exit mapping. |
| L25 | [T04](../packages/core/test/pagination.test.mjs#L97), [V01](../packages/cli/test/pagination.test.mjs#L18) | A one-page cap counts an empty page and retains its non-null cursor. A new traversal resumes to the later match and terminal null. The cap accepts the maximum safe integer. Page-level resumption is documented; no item-level cursor is introduced. |
| L26 | [V01](../packages/cli/test/pagination.test.mjs#L18), [V02](../packages/cli/test/pagination.test.mjs#L63), [V03](../packages/cli/test/pagination.test.mjs#L117), [V04](../packages/cli/test/pagination.test.mjs#L169), [V05](../packages/cli/test/pagination.test.mjs#L206), [V06](../packages/cli/test/pagination.test.mjs#L239), [V07](../packages/cli/test/pagination.test.mjs#L263) | Spawned CLI tests cover all three list commands, JSON input, text output, caps/resume, empty terminal pages, ordinary one-page behavior, numeric and all-page selection, rejected legacy flags, validation, and errors. A real child process exits 4 after its output pipe closes and retains standard SIGTERM termination. Controlled Writable callbacks separately prove backpressure and generator cleanup without additional page pulls. |

## Notification controls

| Scenario | Tests | Asserted behavior and evidence boundary |
| --- | --- | --- |
| N01 | [O21](../packages/core/test/operations.test.mjs#L581), [C10](../packages/cli/test/cli.test.mjs#L344) | Inbox operations work without a route/engine. Starting an empty engine does not create a route. |
| N02 | [O19](../packages/core/test/operations.test.mjs#L522), [E26](../packages/core/test/engine.test.mjs#L686) | New configuration is disabled. A disabled route with existing work admits no attempt. |
| N03 | [E26](../packages/core/test/engine.test.mjs#L686) | Enabling a route with existing ordinary and quiet items admits only eligible work. |
| N04 | [E26](../packages/core/test/engine.test.mjs#L686), [O11](../packages/core/test/operations.test.mjs#L269) | Quiet items remain unread/suppressed. Only ordinary work is notified and quiet-only remaining work admits nothing. |
| N05 | [E25](../packages/core/test/engine.test.mjs#L648), [O11](../packages/core/test/operations.test.mjs#L269) | A quiet item resumes without fetching its body, then reconciliation includes it while preserving unread state. |
| N06 | [J03](../tests/json-schema.test.mjs#L37) | Quiet plus bypass fails before any recipient/send record exists. |
| N07 | [O26](../packages/core/test/operations.test.mjs#L753), [E07](../packages/core/test/engine.test.mjs#L216) | Inbox suppression applies independently to retained and future arrivals. Eligibility checks enforce it. |
| N08 | [O26](../packages/core/test/operations.test.mjs#L753) | Message-only suppression leaves a later arrival's own mode active. |
| N09 | [O11](../packages/core/test/operations.test.mjs#L269), [E07](../packages/core/test/engine.test.mjs#L216) | Message resume leaves inbox suppression intact. Eligibility remains blocked by the inbox mode. |
| N10 | [O26](../packages/core/test/operations.test.mjs#L753), [E07](../packages/core/test/engine.test.mjs#L216) | Inbox resume leaves selected message suppression intact. |
| N11 | [O11](../packages/core/test/operations.test.mjs#L269), [O26](../packages/core/test/operations.test.mjs#L753) | Postponement replaces suppression at inbox and message scopes without resetting generation/progress. |
| N12 | [O11](../packages/core/test/operations.test.mjs#L269) | Expiry is a read-only effective-mode calculation. Later suppression remains authoritative after the old deadline. |
| N13 | [E26](../packages/core/test/engine.test.mjs#L686) | Marking an item read excludes it while a different new item continues to notify. |
| N14 | [O12](../packages/core/test/operations.test.mjs#L312), [E07](../packages/core/test/engine.test.mjs#L216) | Unread archive is ineligible. Restore preserves controls and creates a fresh generation. |
| N15 | [O12](../packages/core/test/operations.test.mjs#L312) | Read/unread while archived preserves generation until restoration. |
| N16 | [E26](../packages/core/test/engine.test.mjs#L686) | Deleting an item during its action leaves a tombstone after success. Subsequent steps do not recreate or notify it. |
| N17 | [E07](../packages/core/test/engine.test.mjs#L216), [O22](../packages/core/test/operations.test.mjs#L633) | Focused, bypass-blocked combinations are ineligible. Retained content stays available through explicit reads. |
| N18 | [E03](../packages/core/test/engine.test.mjs#L115), [O15](../packages/core/test/operations.test.mjs#L409), [C11](../packages/cli/test/cli.test.mjs#L379) | The full 150-item focused-backlog case has one due bypass member. Actual supplied CLI inspection returns its membership without reading it. |
| N19 | [E07](../packages/core/test/engine.test.mjs#L216), [E02](../packages/core/test/engine.test.mjs#L90) | 576 eligibility/enablement combinations cover focus bypass against controls. Separate durable route cooldown tests gate all work. |
| N20 | [E26](../packages/core/test/engine.test.mjs#L686) | Focus release with no due eligible work admits no notice. |
| N21 | [E02](../packages/core/test/engine.test.mjs#L90) | Focus toggles during failure cooldown do not admit early despite due arrivals. |
| N22 | [E02](../packages/core/test/engine.test.mjs#L90), [O12](../packages/core/test/operations.test.mjs#L312), [O22](../packages/core/test/operations.test.mjs#L633) | Repeated focus changes/replays preserve repeat progress and failure cooldown. |
| N23 | [O26](../packages/core/test/operations.test.mjs#L753), [O19](../packages/core/test/operations.test.mjs#L522), [E27](../packages/core/test/engine.test.mjs#L721) | Deferrals and route settings preserve progress/cooldown. Overdue generations coalesce on clean restart. |
| N24 | [O12](../packages/core/test/operations.test.mjs#L312), [E04](../packages/core/test/engine.test.mjs#L144) | Read/unread rearms a generation. Stale progress cannot advance it while genuine route failure still updates cooldown. |

## Attempt outcomes and scheduling

| Scenario | Tests | Asserted behavior and evidence boundary |
| --- | --- | --- |
| E01 | [D01](../packages/core/test/delivery.test.mjs#L13), [E01](../packages/core/test/engine.test.mjs#L69), [E14](../packages/core/test/engine.test.mjs#L379) | Real zero-exit command gives submitted. Engine keeps work pending with stage-zero delay and persisted jitter. |
| E02 | [E01](../packages/core/test/engine.test.mjs#L69) | Controlled-clock submissions assert nominal 30/60/120/120-second repeats. |
| E03 | [E02](../packages/core/test/engine.test.mjs#L90), [E14](../packages/core/test/engine.test.mjs#L379) | Controlled failures assert 5/15/30/60/120/300/300-second backoff and unchanged item stages. Jitter is bounded. |
| E04 | [E02](../packages/core/test/engine.test.mjs#L90), [E04](../packages/core/test/engine.test.mjs#L144) | Submission resets matching route failure count. Stale covered item controls/generations cannot receive progress. |
| E05 | [E20](../packages/core/test/engine.test.mjs#L506) | Fresh arrivals are admitted at minimum intervals before an older pending repeat. |
| E06 | [E04](../packages/core/test/engine.test.mjs#L144) | An arrival during an active attempt remains at stage zero. Later route failure still applies. |
| E07 | [E06](../packages/core/test/engine.test.mjs#L187), [E20](../packages/core/test/engine.test.mjs#L506) | Coverage is bounded and all remainder items drain fairly without advancing the older not-due item. |
| E08 | [E06](../packages/core/test/engine.test.mjs#L187), [Q02](../tests/engine-process.test.mjs#L44) | Two concurrent slots and route rotation are asserted. A second live owner cannot admit competing work. |
| E09 | [E21](../packages/core/test/engine.test.mjs#L530) | Suppression committed before admission prevents invocation. |
| E10 | [E21](../packages/core/test/engine.test.mjs#L530) | Suppression during an already-admitted action permits that cue but prevents later attempts and stale progress. |
| E11 | [E04](../packages/core/test/engine.test.mjs#L144) | Suppress/resume during invocation changes control revisions and rejects old item advancement. |
| E12 | [E04](../packages/core/test/engine.test.mjs#L144) | Read/unread during failure preserves the fresh generation and applies current route cooldown. |
| E13 | [E05](../packages/core/test/engine.test.mjs#L169), [E24](../packages/core/test/engine.test.mjs#L597), [O19](../packages/core/test/operations.test.mjs#L522) | Old enablement/action revisions settle their slot without blocking replacement state. Rebinding preserves the existing active slot and cooldown. |
| E14 | [E22](../packages/core/test/engine.test.mjs#L552), [D05](../packages/core/test/delivery.test.mjs#L57) | A real command writes a side effect then times out. Outcome is uncertain, stage stays pending, and cooldown is retained. |
| E15 | [D06](../packages/core/test/delivery.test.mjs#L65), [E23](../packages/core/test/engine.test.mjs#L573) | Missing/invalid action validation blocks. Removing a previously valid executable persists a route block and prevents tight retries. |
| E16 | [D01](../packages/core/test/delivery.test.mjs#L13) | An ordinary nonzero process exit is `temporaryFailure`. |
| E17 | [D02](../packages/core/test/delivery.test.mjs#L21) | All zero/nonzero and structured-outcome combinations enforce precedence. Nonzero cannot be upgraded to submitted. |
| E18 | [D03](../packages/core/test/delivery.test.mjs#L33), [D04](../packages/core/test/delivery.test.mjs#L45) | Malformed, duplicate-key, instruction-like, and oversized output fall back to process evidence with bounded diagnostics. |
| E19 | [E23](../packages/core/test/engine.test.mjs#L573), [O19](../packages/core/test/operations.test.mjs#L522) | Repair and retry clear blockage after validation, preserving unrelated route progress and cooldown. |
| E20 | [E11](../packages/core/test/engine.test.mjs#L322), [E26](../packages/core/test/engine.test.mjs#L686), [E07](../packages/core/test/engine.test.mjs#L216) | No eligible work produces no invocation. Status identifies message suppression, stopped engine, and missing IDs separately. |
| E21 | [E13](../packages/core/test/engine.test.mjs#L358), [E30](../packages/core/test/engine.test.mjs#L828), [O19](../packages/core/test/operations.test.mjs#L522) | Existing repeat/admission deadlines survive settings edits. An active action keeps its admitted deadline. The next action uses the new deadline. |
| E22 | [E02](../packages/core/test/engine.test.mjs#L90) | New traffic and repeated focus toggles cannot reset route failure backoff or multiply attempts. |
| E23 | [E27](../packages/core/test/engine.test.mjs#L721) | A one-day clean downtime yields one coalesced catch-up notice, not one per missed interval. |

## Recovery and fencing

| Scenario | Tests | Asserted behavior and evidence boundary |
| --- | --- | --- |
| R01 | [P02](../tests/persistence.test.mjs#L35), [E12](../packages/core/test/engine.test.mjs#L338), [E19](../packages/core/test/engine.test.mjs#L489) | A killed accepted send has no signal. Durable state remains. Separate no-signal reconciliation and prompt event wake are tested. |
| R02 | [E12](../packages/core/test/engine.test.mjs#L338), [E25](../packages/core/test/engine.test.mjs#L648) | Without all change signals, reconciliation finds arrivals, resumed old work, restored/unread items, and expired postponement. |
| R03 | [Q01](../tests/engine-process.test.mjs#L12), [E09](../packages/core/test/engine.test.mjs#L271) | Real SIGKILL after admission/before invocation retains an active record. Abandoned ownership recovers uncertain work conservatively. |
| R04 | [Q01](../tests/engine-process.test.mjs#L12) | Real external marker exists before process kill after invocation. Restart retains work and can retry without duplicating message content. |
| R05 | [Q01](../tests/engine-process.test.mjs#L12), [E01](../packages/core/test/engine.test.mjs#L69), [E14](../packages/core/test/engine.test.mjs#L379) | Result-commit SIGKILL preserves submitted progress. Clean handoffs retain selected jitter/deadlines. |
| R06 | [P04](../tests/persistence.test.mjs#L68), [F05](../packages/core/test/foundation-review.test.mjs#L121) | Process kill inside/after a control transaction proves atomic rollback or committed state plus receipt. |
| R07 | [Q04](../tests/engine-process.test.mjs#L94) | SIGKILL after admission and a new recovery process preserve active focus, another inbox's suppression, and a future item postponement. |
| R08 | [Q02](../tests/engine-process.test.mjs#L44), [E08](../packages/core/test/engine.test.mjs#L255) | Two live processes demonstrate exclusive ownership. Synthetic current lease also rejects step. |
| R09 | [E15](../packages/core/test/engine.test.mjs#L397) | Injected owner/epoch replacement fences the returning old result and prevents releasing replacement state. |
| R10 | [E16](../packages/core/test/engine.test.mjs#L415), [P06](../tests/persistence.test.mjs#L93) | Injected admission-store failure invokes no action. Public SQLite capacity failure reports no accepted send. |
| R11 | [E16](../packages/core/test/engine.test.mjs#L415) | Injected result-store failure after invocation leaves the attempt unsettled and returns unknown, with no false repeat advancement. |
| R12 | [E17](../packages/core/test/engine.test.mjs#L460), [E18](../packages/core/test/engine.test.mjs#L473) | Forward clock jump expires ownership safely. Backward jump cannot extend an action's monotonic execution bound. |
| R13 | [Q01](../tests/engine-process.test.mjs#L12), [E09](../packages/core/test/engine.test.mjs#L271) | Crash recovery persists one floor, keeps ordinary scheduling progress, and does not reroll the floor across later steps. |
| R14 | [E29](../packages/core/test/engine.test.mjs#L796), [D08](../packages/core/test/delivery.test.mjs#L87), [Q01](../tests/engine-process.test.mjs#L12), [C10](../packages/cli/test/cli.test.mjs#L344) | Graceful stop during a hanging action is bounded and keeps uncertain work. Cancellation evidence and real forced termination are tested separately. |
| R15 | [P05](../tests/persistence.test.mjs#L83), [P01](../tests/persistence.test.mjs#L14) | Newer schema refuses to open without file mutation. Mismatched stored/manifest identity fails explicitly. |
| R16 | [Q03](../tests/engine-process.test.mjs#L60) | A deliberate older SQLite backup loses later send/item history while retaining saved controls. This is rollback evidence, not restart durability. |
| R17 | [Q01](../tests/engine-process.test.mjs#L12) | Repeated separate worker processes wait, then progress after one durable recovery floor. Clean step behavior is independently tested. |

## CLI, API, and operations

| Scenario | Tests | Asserted behavior and evidence boundary |
| --- | --- | --- |
| C01 | [C01](../packages/cli/test/cli.test.mjs#L18), [J02](../tests/json-schema.test.mjs#L22) | All 30 required operations have schemas and CLI mappings. Every bounded mapping dispatches to its operation. |
| C02 | [C02](../packages/cli/test/cli.test.mjs#L41), [C10](../packages/cli/test/cli.test.mjs#L344) | All 29 bounded successful inputs have CLI/API data parity after normalizing observations. Foreground lifecycle is checked separately. |
| C03 | [C03](../packages/cli/test/cli.test.mjs#L121), [C08](../packages/cli/test/cli.test.mjs#L299), [C15](../packages/cli/test/cli.test.mjs#L590), [C04](../packages/cli/test/cli.test.mjs#L167) | UTF-8 text files, structured stdin, whitespace/quotes, and raw malformed bytes are tested. Absolute complete-operation and JSON body files with spaces preserve structured content and literal values. |
| C04 | [C05](../packages/cli/test/cli.test.mjs#L195) | Mixed JSON/convenience flags, mismatched inbox selectors, and contradictory aliases fail before mutation. |
| C05 | [C06](../packages/cli/test/cli.test.mjs#L230), [C14](../packages/cli/test/cli.test.mjs#L564), [F04](../packages/core/test/foundation-review.test.mjs#L89), [F07](../packages/core/test/foundation-review.test.mjs#L166), [F08](../packages/core/test/foundation-review.test.mjs#L189) | Explicit/environment/client-config/default tiers and operation-specific deadline ranges are asserted. Malformed explicit selectors never fall back. |
| C06 | [C03](../packages/cli/test/cli.test.mjs#L121), [C15](../packages/cli/test/cli.test.mjs#L590) | Convenience default sender, `--from`, `--no-sender`, omitted JSON sender, and explicit null sender preserve their distinct behavior. |
| C07 | [C03](../packages/cli/test/cli.test.mjs#L121), [C01](../packages/cli/test/cli.test.mjs#L18) | Bounded CLI calls parse as one JSON envelope. List output is explicitly one line with metadata only. |
| C08 | [C07](../packages/cli/test/cli.test.mjs#L282), [C13](../packages/cli/test/cli.test.mjs#L554), [O03](../packages/core/test/operations.test.mjs#L52) | Real CLI partial/rejected exits preserve recipients. Unresolved/unknown exit 4 uses the same tested output classifier plus API-boundary unresolved injection. No production fault flag is shipped. |
| C09 | [P07](../tests/persistence.test.mjs#L111) | Closing stdout after a committed mutation fails the process output while replay recovers its durable receipt. |
| C10 | [C06](../packages/cli/test/cli.test.mjs#L230), [C01](../packages/cli/test/cli.test.mjs#L18) | Schema/version/context work without engine execution. Invalid config is reported read-only. |
| C11 | [C10](../packages/cli/test/cli.test.mjs#L344) | Foreground start/stop does not create or enable routes. Run rejects a bounded explicit deadline. |
| C12 | [E08](../packages/core/test/engine.test.mjs#L255), [E18](../packages/core/test/engine.test.mjs#L473), [C11](../packages/cli/test/cli.test.mjs#L379), [Q02](../tests/engine-process.test.mjs#L44) | Insufficient budgets invoke nothing. Hanging actions stay bounded. Another live owner yields `ENGINE_BUSY`. |
| C13 | [E11](../packages/core/test/engine.test.mjs#L322), [E07](../packages/core/test/engine.test.mjs#L216), [E28](../packages/core/test/engine.test.mjs#L739) | Status separates controls/route/engine and explicit missing items. Current backend completes scans and returns real counts. No unavailable-count branch is fabricated. |
| C14 | [O19](../packages/core/test/operations.test.mjs#L522), [D04](../packages/core/test/delivery.test.mjs#L45), [O05](../packages/core/test/operations.test.mjs#L111) | Route values and output diagnostics redact explicit secrets. No body appears in status/receipt/metadata. Intentional `getMessage` remains the content endpoint. |
| C15 | [D07](../packages/core/test/delivery.test.mjs#L77), [C03](../packages/cli/test/cli.test.mjs#L121) | Hostile-looking text is literal in argv, environment, and stdin. No shell is implicitly involved. |
| C16 | [E24](../packages/core/test/engine.test.mjs#L597), [E28](../packages/core/test/engine.test.mjs#L739) | Detailed history/membership pruning preserves send identities, receipts, active state, and latest block evidence after repair. Route and notification status expose that evidence with matching typed schemas. |
| C17 | [C15](../packages/cli/test/cli.test.mjs#L590), [C09](../packages/cli/test/cli.test.mjs#L314), [C11](../packages/cli/test/cli.test.mjs#L379) | A CLI-only first-use scenario creates instance/inboxes, discovers IDs, sends, controls modes, configures routes, and retries. Companion CLI flows cover lifecycle and inspection. |
| C18 | [E13](../packages/core/test/engine.test.mjs#L358), [E08](../packages/core/test/engine.test.mjs#L255) | Maximum action deadline fits maximum step budget. Insufficient budget admits nothing and preserves work. |

## Test catalog

The process-crash template Q01 expands to `afterAdmissionCommit`, `beforeInvocation`, `afterInvocation`, and `afterResultCommit`.

| Reference | Exact test title | Source |
| --- | --- | --- |
| O01 | `A04/A08: inbox creation preserves controls and sends deduplicate recipient IDs` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L18) |
| O02 | `A06: creating a rejected destination cannot make the old send deliver` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L37) |
| O03 | `S05/S06: independent terminal outcomes survive partial-send recovery` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L52) |
| O04 | `S12/S13: tightened limits preserve send replay and block only unresolved progress` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L80) |
| O05 | `S07/S08/S24: replay cannot resurrect content or reset recipient state` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L111) |
| O06 | `S14/S15/S17: canonical intent ignores key/recipient ordering and preserves body array ordering` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L140) |
| O07 | `S19-S23: reply resolution is explicit, does not reply-all, and changes no state` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L164) |
| O08 | `I01/I03/I05: reads are observational and independent state fields survive updates` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L191) |
| O09 | `I10/I11: selected-set validation and revisions are atomic before field changes` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L215) |
| O10 | `I12/I14: no-op controls and repeated deletion preserve terminal revisions` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L236) |
| O11 | `N04/N07-N12: item and inbox controls are independent and expiry is observational` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L269) |
| O12 | `N14/N15/N22-N24: only base availability transitions rearm work` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L312) |
| O13 | `L01-L05: pagination bounds arrivals, permits empty pages, and advances through live filters` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L349) |
| O14 | `L06/L07: cursors bind scope, filters, and size without exposing bodies` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L376) |
| O15 | `L09/L10/N18: notice membership excludes older quiet, older not-due, and later arrivals` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L409) |
| O16 | `L11/L12: notice inspection uses current metadata without rechecking generation or eligibility` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L433) |
| O17 | `L13-L15: notice pagination inherits selection and fails if membership is pruned` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L468) |
| O18 | `L06: lowering a page maximum invalidates an existing larger cursor` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L508) |
| O19 | `N02/E13/E19/E21: route replacement preserves cooldown and slot, and secrets are redacted` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L522) |
| O20 | `opaque IDs including constructor have no object-prototype behavior` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L570) |
| O21 | `I07-I09: SQLite replays historical control receipts without changing newer fields` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L581) |
| O22 | `I08/I10: SQLite preserves omitted patch intent and terminal revision-conflict evidence` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L633) |
| O23 | `I15/S24: SQLite replays expired postponement and deletion after content is gone` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L677) |
| O24 | `A09: bounded inbox inventory captures recipients without including later registrations` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L711) |
| O25 | `S18/S21/I13: new IDs preserve intentional repeats and deletion never cascades` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L729) |
| O26 | `N07/N08/N10/N23: scope replacements preserve other controls and pending progress` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L753) |
| O27 | `A10: independent SQLite instances isolate identical inbox and message IDs` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L794) |
| O28 | `I08: SQLite configure and settings replays cannot restore obsolete configuration` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L810) |
| O29 | `L02/L03: scans terminate while arrivals continue and live read/deletion removes unscanned items` | [packages/core/test/operations.test.mjs](../packages/core/test/operations.test.mjs#L841) |
| E01 | `E01/E02/R05/R17: persisted default repeat sequence survives clean bounded handoffs` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L69) |
| E02 | `E03/E04/E22: failure backoff survives arrivals and focus storms, then submission resets failures` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L90) |
| E03 | `N18/L09-L12: focused notice covers only due bypass members and remains inspectable after submission` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L115) |
| E04 | `E05/E06/E11/E12: result fences preserve arrivals and rearmed generations while route failure applies` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L144) |
| E05 | `E13: old route outcome releases only its own slot and cannot block a replacement` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L169) |
| E06 | `E07/E08: bounded coverage and persisted route rotation give fair concurrent progress` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L187) |
| E07 | `Notification eligibility matrix preserves independent read, placement, modes, and focus gates` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L216) |
| E08 | `R08/C12/C18: active owner conflicts and insufficient budgets admit no delivery` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L255) |
| E09 | `R03/R13/R17: abandoned attempt becomes uncertain and recovery floor is persisted only once` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L271) |
| E10 | `L15/L16/C16: attempt pruning removes membership together and keeps recent history across route revisions` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L303) |
| E11 | `E20/C13: status separates independent controls, route state, engine observation, and missing items` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L322) |
| E12 | `R02/R14: foreground engine reconciles lost events and stops cleanly` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L338) |
| E13 | `E21/C18: maximum action deadline fits maximum step budget and existing admission deadlines survive edits` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L358) |
| E14 | `E01/E03/R05: jitter chooses within configured bounds once and remains durable` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L379) |
| E15 | `R09: stale owner returning after replacement cannot settle or release replacement state` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L397) |
| E16 | `R10/R11: failed admission never invokes and failed result commit preserves an unresolved attempt` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L415) |
| E17 | `R12: an expired lease fences a result after a forward wall-clock jump` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L460) |
| E18 | `R12: a backward wall-clock jump does not extend a hanging invocation's monotonic deadline` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L473) |
| E19 | `R01/R02: an event hint wakes a running engine before its long reconciliation timer` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L489) |
| E20 | `E05/E07: fresh arrivals and bounded coverage remainder progress before older repeat deadlines` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L506) |
| E21 | `E09/E10: suppression before admission prevents invocation and suppression after admission fences progress` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L530) |
| E22 | `E14: real command side effect before timeout is uncertain and keeps work pending` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L552) |
| E23 | `E15/E19: a removed executable blocks the persisted route without tight retries and repair restores it` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L573) |
| E24 | `L16/C16: notice membership survives active rebinding and reopen while pruning preserves identities and block evidence` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L597) |
| E25 | `R02: reconciliation finds expired postponement and resumed old items when all event hints are lost` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L648) |
| E26 | `N02/N03/N04/N13/N16/N20: route opt-in and ordinary lifecycle changes gate notification independently` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L686) |
| E27 | `E23: a long clean stop coalesces overdue generations into one ordinary catch-up notice` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L721) |
| E28 | `L08/C16: pruning during history pagination reports loss and preserves latest block evidence after repair` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L739) |
| E29 | `R14: graceful stop waits for a bounded active action and preserves uncertain work` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L796) |
| E30 | `E21: editing an action deadline during invocation changes only later admissions` | [packages/core/test/engine.test.mjs](../packages/core/test/engine.test.mjs#L828) |
| D01 | `E01/E16: ordinary zero and nonzero process exits select submission and retryable failure` | [packages/core/test/delivery.test.mjs](../packages/core/test/delivery.test.mjs#L13) |
| D02 | `E17: structured output precedence cannot upgrade nonzero exit to submitted` | [packages/core/test/delivery.test.mjs](../packages/core/test/delivery.test.mjs#L21) |
| D03 | `E18: malformed and instruction-like stdout falls back without retaining its instructions` | [packages/core/test/delivery.test.mjs](../packages/core/test/delivery.test.mjs#L33) |
| D04 | `E18/C14: oversized stdout/stderr drains, stays bounded, and does not leak environment secrets` | [packages/core/test/delivery.test.mjs](../packages/core/test/delivery.test.mjs#L45) |
| D05 | `E14: an action that hangs after invocation becomes uncertain within its deadline` | [packages/core/test/delivery.test.mjs](../packages/core/test/delivery.test.mjs#L57) |
| D06 | `E15: missing executable and invalid action are blocked without invocation` | [packages/core/test/delivery.test.mjs](../packages/core/test/delivery.test.mjs#L65) |
| D07 | `C15: arguments, environment, and notice remain literal data without shell evaluation` | [packages/core/test/delivery.test.mjs](../packages/core/test/delivery.test.mjs#L77) |
| D08 | `R14: cancellation before invocation is conclusive and cancellation afterward is uncertain` | [packages/core/test/delivery.test.mjs](../packages/core/test/delivery.test.mjs#L87) |
| P01 | `A01-A04 creation is recoverable at each durable boundary and never overwrites identity` | [tests/persistence.test.mjs](../tests/persistence.test.mjs#L14) |
| P02 | `S02 S09 R01 accepted send survives SIGKILL before response and event signaling` | [tests/persistence.test.mjs](../tests/persistence.test.mjs#L35) |
| P03 | `A05 S03-S04 I05-I06 L01 separate-process concurrent writes serialize identities and independent fields` | [tests/persistence.test.mjs](../tests/persistence.test.mjs#L47) |
| P04 | `R06 I02 atomic control survives kill after commit and rolls back kill inside transaction` | [tests/persistence.test.mjs](../tests/persistence.test.mjs#L68) |
| P05 | `R15 newer schemas fail before modifying storage` | [tests/persistence.test.mjs](../tests/persistence.test.mjs#L83) |
| P06 | `I16 R10 disk capacity failure rejects new transaction while preserving accepted state` | [tests/persistence.test.mjs](../tests/persistence.test.mjs#L93) |
| P07 | `C09 stdout failure after committed mutation leaves recoverable receipt` | [tests/persistence.test.mjs](../tests/persistence.test.mjs#L111) |
| P08 | `S10 absent status is only an observation while a separate send remains in flight` | [tests/persistence.test.mjs](../tests/persistence.test.mjs#L137) |
| P09 | `S11 uncertain commit returns recovery cue and replay converges to durable acceptance` | [tests/persistence.test.mjs](../tests/persistence.test.mjs#L150) |
| P10 | `I06 competing same-field writes have a definite receipt revision order` | [tests/persistence.test.mjs](../tests/persistence.test.mjs#L161) |
| Q01 | `R03-R05 R13 R17 process SIGKILL at ${crashPoint} preserves work and bounded handoffs progress` | [tests/engine-process.test.mjs](../tests/engine-process.test.mjs#L12) |
| Q02 | `R08 separate live processes cannot own/admit one instance concurrently` | [tests/engine-process.test.mjs](../tests/engine-process.test.mjs#L44) |
| Q03 | `R07 R16 backup rollback explicitly loses later history while saved controls persist` | [tests/engine-process.test.mjs](../tests/engine-process.test.mjs#L60) |
| Q04 | `R07 killed engine preserves focus, inbox suppression, and item postponement` | [tests/engine-process.test.mjs](../tests/engine-process.test.mjs#L94) |
| J01 | `S14-S17 strict JSON profile rejects lossy or ambiguous values and preserves JCS equivalence` | [tests/json-schema.test.mjs](../tests/json-schema.test.mjs#L10) |
| J02 | `C01 complete machine-readable schemas close request shapes and expose each required API` | [tests/json-schema.test.mjs](../tests/json-schema.test.mjs#L22) |
| J03 | `S16 invalid envelopes and control shapes have no recipient effects` | [tests/json-schema.test.mjs](../tests/json-schema.test.mjs#L37) |
| F01 | `A01/A02: manifest cannot overlap the database or its reserved artifacts` | [packages/core/test/foundation-review.test.mjs](../packages/core/test/foundation-review.test.mjs#L32) |
| F02 | `A01/A02: symlinked parent paths cannot hide a reserved manifest collision` | [packages/core/test/foundation-review.test.mjs](../packages/core/test/foundation-review.test.mjs#L48) |
| F03 | `A02: new initialization preserves unrelated existing adapter artifact files` | [packages/core/test/foundation-review.test.mjs](../packages/core/test/foundation-review.test.mjs#L67) |
| F04 | `C05: expired mutation budget cannot commit acceptance or bind send identity` | [packages/core/test/foundation-review.test.mjs](../packages/core/test/foundation-review.test.mjs#L89) |
| F05 | `R06: a budget exhausted inside the transaction rolls back its candidate state` | [packages/core/test/foundation-review.test.mjs](../packages/core/test/foundation-review.test.mjs#L121) |
| F06 | `I15: timestamp validation rejects impossible civil dates before normalization` | [packages/core/test/foundation-review.test.mjs](../packages/core/test/foundation-review.test.mjs#L143) |
| F07 | `C05: explicit expired adapter call budgets reject both reads and transactions` | [packages/core/test/foundation-review.test.mjs](../packages/core/test/foundation-review.test.mjs#L166) |
| F08 | `C05: public dispatch enforces the deadline carried by a reused open handle` | [packages/core/test/foundation-review.test.mjs](../packages/core/test/foundation-review.test.mjs#L189) |
| F09 | `S16: invalid UTF-8 in a manifest cannot silently resolve to a replacement-character path` | [packages/core/test/foundation-review.test.mjs](../packages/core/test/foundation-review.test.mjs#L217) |
| C01 | `C01: every public operation has a canonical CLI mapping and schema` | [packages/cli/test/cli.test.mjs](../packages/cli/test/cli.test.mjs#L18) |
| C02 | `C02: every bounded operation has CLI/API result parity for successful inputs` | [packages/cli/test/cli.test.mjs](../packages/cli/test/cli.test.mjs#L41) |
| C03 | `C02/C03/C06/C07: lossless JSON, text, default sender, and explicit senderless sends` | [packages/cli/test/cli.test.mjs](../packages/cli/test/cli.test.mjs#L121) |
| C04 | `C03: absolute operation and JSON body files preserve structured content and literal paths` | [packages/cli/test/cli.test.mjs](../packages/cli/test/cli.test.mjs#L167) |
| C05 | `C04: unknown flags, mixed input, contradictory aliases, and mismatched inboxes fail before mutation` | [packages/cli/test/cli.test.mjs](../packages/cli/test/cli.test.mjs#L195) |
| C06 | `C05/C10: context precedence is explicit, closed, validated, and read-only` | [packages/cli/test/cli.test.mjs](../packages/cli/test/cli.test.mjs#L230) |
| C07 | `C08: rejected and partial sends preserve recipient outcomes and exit classes` | [packages/cli/test/cli.test.mjs](../packages/cli/test/cli.test.mjs#L282) |
| C08 | `C03: strict JSON and raw UTF-8 reject malformed input without silent replacement` | [packages/cli/test/cli.test.mjs](../packages/cli/test/cli.test.mjs#L299) |
| C09 | `C17: canonical control workflow, alias semantics, and stable request replay` | [packages/cli/test/cli.test.mjs](../packages/cli/test/cli.test.mjs#L314) |
| C10 | `C11: engine run emits lifecycle envelopes and handles SIGTERM without enabling routes` | [packages/cli/test/cli.test.mjs](../packages/cli/test/cli.test.mjs#L344) |
| C11 | `C12/C17/N18: CLI route setup, bounded step, and executable notice-scoped inspection` | [packages/cli/test/cli.test.mjs](../packages/cli/test/cli.test.mjs#L379) |
| C12 | `Parser rejects repeated scalar flags and preserves literal values` | [packages/cli/test/cli.test.mjs](../packages/cli/test/cli.test.mjs#L542) |
| C13 | `C08: exit classification preserves unresolved, unknown, partial, and operational evidence` | [packages/cli/test/cli.test.mjs](../packages/cli/test/cli.test.mjs#L554) |
| C14 | `C05: all context tiers and operation-specific deadline ranges remain explicit` | [packages/cli/test/cli.test.mjs](../packages/cli/test/cli.test.mjs#L564) |
| C15 | `C17/C06: first use through CLI only, explicit sender choices, and independent controls` | [packages/cli/test/cli.test.mjs](../packages/cli/test/cli.test.mjs#L590) |
| H01 | `Message history uses exact admission membership and excludes a later arrival` | [packages/core/test/notification-history.test.mjs](../packages/core/test/notification-history.test.mjs#L17) |
| H02 | `Filtered history retains active and settled attempts across generations, route replacement, deletion, and reopen` | [packages/core/test/notification-history.test.mjs](../packages/core/test/notification-history.test.mjs#L76) |
| H03 | `Unknown message IDs and IDs without coverage in the selected inbox return ordinary empty history` | [packages/core/test/notification-history.test.mjs](../packages/core/test/notification-history.test.mjs#L166) |
| H04 | `Filtered cursors inherit message ID, reject changes, preserve empty scan pages, and exclude new attempts` | [packages/core/test/notification-history.test.mjs](../packages/core/test/notification-history.test.mjs#L188) |
| H05 | `Unfiltered cursors retain their legacy empty-filter shape and reject adding a message filter` | [packages/core/test/notification-history.test.mjs](../packages/core/test/notification-history.test.mjs#L227) |
| H06 | `Filtered history reports inbox-wide retention boundaries even for empty pages and pruning between pages` | [packages/core/test/notification-history.test.mjs](../packages/core/test/notification-history.test.mjs#L251) |
| C16 | `L21: notification attempt message filtering preserves CLI/API parity and cursor scope` | [packages/cli/test/cli.test.mjs](../packages/cli/test/cli.test.mjs#L426) |
| C17 | `Selected-message commands still accept repeated message IDs` | [packages/cli/test/cli.test.mjs](../packages/cli/test/cli.test.mjs#L517) |
| H07 | `Message membership checks are limited to the current attempt scan page` | [packages/core/test/notification-history.test.mjs](../packages/core/test/notification-history.test.mjs#L294) |
| H08 | `History errors preserve inbox lookup precedence while invalid cursors remain authoritative` | [packages/core/test/notification-history.test.mjs](../packages/core/test/notification-history.test.mjs#L355) |

| T01 | `Page iteration continues from an empty unread page to the next matching message` | [packages/core/test/pagination.test.mjs](../packages/core/test/pagination.test.mjs#L14) |
| T02 | `Page iteration reads lazily, does not prefetch, and stops when the consumer breaks` | [packages/core/test/pagination.test.mjs](../packages/core/test/pagination.test.mjs#L36) |
| T03 | `Page iteration keeps the original upper bound while evaluating filters live` | [packages/core/test/pagination.test.mjs](../packages/core/test/pagination.test.mjs#L69) |
| T04 | `A page cap counts empty pages and leaves an ordinary resumable cursor` | [packages/core/test/pagination.test.mjs](../packages/core/test/pagination.test.mjs#L97) |
| T05 | `Selection is captured on first advance and yielded objects cannot steer continuation` | [packages/core/test/pagination.test.mjs](../packages/core/test/pagination.test.mjs#L121) |
| T06 | `Inbox and filtered notification attempt iteration preserve their page contracts` | [packages/core/test/pagination.test.mjs](../packages/core/test/pagination.test.mjs#L163) |
| T07 | `Attempt iteration preserves current retention metadata when history is pruned between pages` | [packages/core/test/pagination.test.mjs](../packages/core/test/pagination.test.mjs#L195) |
| T08 | `Invalid helper options and unsupported operations fail before accessing storage` | [packages/core/test/pagination.test.mjs](../packages/core/test/pagination.test.mjs#L225) |
| T09 | `An ordinary first-page error is yielded unchanged and terminates iteration` | [packages/core/test/pagination.test.mjs](../packages/core/test/pagination.test.mjs#L261) |
| T10 | `An invalidated continuation is yielded unchanged without restarting the scan` | [packages/core/test/pagination.test.mjs](../packages/core/test/pagination.test.mjs#L276) |
| T11 | `A retryable storage error is yielded once without retrying` | [packages/core/test/pagination.test.mjs](../packages/core/test/pagination.test.mjs#L297) |
| T12 | `Lost notice membership yields NOTICE_UNAVAILABLE instead of broadening the scan` | [packages/core/test/pagination.test.mjs](../packages/core/test/pagination.test.mjs#L331) |
| V01 | `CLI traversal preserves empty filtered pages, max-page cursors, JSON input, and single-page defaults` | [packages/cli/test/pagination.test.mjs](../packages/cli/test/pagination.test.mjs#L18) |
| V02 | `CLI inbox and message-filtered attempt traversal retain their ordinary page envelopes` | [packages/cli/test/pagination.test.mjs](../packages/cli/test/pagination.test.mjs#L63) |
| V03 | `CLI traversal rejects invalid adapter flags and preserves operation errors` | [packages/cli/test/pagination.test.mjs](../packages/cli/test/pagination.test.mjs#L117) |
| V04 | `CLI traversal stops on closed output and retains standard SIGTERM behavior` | [packages/cli/test/pagination.test.mjs](../packages/cli/test/pagination.test.mjs#L169) |
| V05 | `Traversal output waits for slow writes and stops pulling pages after closure` | [packages/cli/test/pagination.test.mjs](../packages/cli/test/pagination.test.mjs#L206) |
| V06 | `Traversal output handles broken and already closed streams without pulling further pages` | [packages/cli/test/pagination.test.mjs](../packages/cli/test/pagination.test.mjs#L239) |
| V07 | `Traversal output preserves successful pages before an error and shares the text renderer` | [packages/cli/test/pagination.test.mjs](../packages/cli/test/pagination.test.mjs#L263) |

## Remaining evidence boundaries

- Partial-recipient unavailability is exercised through the adapter observation hook. The shipped single local SQLite transaction does not create independent remote partitions.
- Unresolved CLI exit classification is verified without adding a production-only fault-injection flag. The uncertain durable-commit and per-recipient unresolved paths are independently tested through the public API.
- Process kills and SQLite flush settings are evidence for the documented local process-crash boundary. They do not establish power-loss behavior on every filesystem or storage device.
- Synthetic concurrency and coverage tests verify finite examples under available capacity. Performance measurements and the 100-inbox validation scenario belong in the release report, not an unqualified throughput guarantee.
- Harness activation, busy-input handling, draft preservation, and model receipts are outside the generic implementation claims.
