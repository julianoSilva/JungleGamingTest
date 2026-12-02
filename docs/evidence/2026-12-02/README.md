# Complete test evidence — 2026-12-02

These committed files preserve the findings independently of ignored local artifacts.

- `final-checkup.json`: final recheck of committed revision `1177d76`: complete passing 523-test system command, 11 runtime scenarios, 20 Keycloak checks, broker recovery and fresh demo with migration 0005 reversal/reapplication and 85.00 BRL reconciliation. Records read-only development consistency/health, unchanged retained data, cleanup, source/raw hashes and deferred limits. No implementation changes were needed.

- `money-scale.json`: strict monetary scale CHECKs and string ORM mapping; 523 passing component tests, 11 runtime scenarios, 20 Keycloak checks, broker recovery, 71 focused tests and development migration with unchanged monetary values. Includes the reconciliation/raw-scale compatibility fixes found during verification.

Root-level captured `.log` files were subsequently moved into `logs/` with their original basenames and contents. Historical JSON references to a root log such as `.auth07-system.log` now resolve locally as `logs/.auth07-system.log`; original hashes and recorded paths are retained as execution history. Suite-specific artifact folders are unchanged. New manual captures should use `logs/`, as shown in [the test guide](../../TESTING.md).

- `challenge-evaluation.json`: fresh section 14 assessment on `3d90f5b`, complete passing system command (518 tests, 11 runtime scenarios, 20 Keycloak checks and actual broker recovery), eight weighted areas and eight automatic-fail conditions, source/report hashes and retained performance/durability limits. See [the criteria crosswalk](../../CHALLENGE_EVALUATION.md).

- `broker-recovery.json`: point 4 failure-policy decision, 517 component tests, 11 runtime scenarios, 20 Keycloak checks, 15 final focused recovery tests, and successful actual broker-replacement acceptance. Includes the corrected inbox snapshot harness failure, separate successful stage rerun, source/raw hashes and explicit lost-intake/DLQ limits. The initial aggregate command exited 1 in that corrected last stage; no claim of a second full aggregate run is made.

- `summary.json`: commands/results, source identity and all 36 scenario attempts.
- `source-manifest.json`: hashes of the 133 runtime/build/test inputs used by this run.
- `system-result.json`: strict typecheck and 416-test result, output tail and original log hash.
- `runtime.json` / `demo.json`: passing production-entry-point acceptance and demo results.
- `stress-initial.json`: original full-profile failure at ST-06, including eight HTTP 503 responses.
- `stress-st06-retest.json`: successful isolated reproduction attempt at the same concurrency/scale.
- `stress-continuation.json`: ST-07–35 results and ST-36 outbox timeout, with the total pending-row count and representative samples.
- `outbox-plan.json` / `soak-observations.jsonl`: read-only query-plan/backlog/financial-consistency observations.
- `raw-report-hashes.json`: original artifact hashes and mappings to these copies.
- `503-investigation.json`: subsequent natural and deliberately overloaded diagnostic experiments; see [interpretation and repeat commands](../../503_INVESTIGATION.md).
- `outbox-optimized-plan.json` / `outbox-optimized-st36.json`: direct before/after claim plans, passing 418-test regression run and the still-failing full-default ST-36 optimization retest; see [analysis](../../OUTBOX_OPTIMIZATION.md).
- `auth02-infrastructure.json`: eight isolated Keycloak infrastructure checks, restart/recreation persistence, database access denials, source hashes and 197 passing unit tests; no tokens/credentials retained. See [local infrastructure guide](../../KEYCLOAK_LOCAL.md).
- `auth03-realm.json`: eleven fresh-stack realm/token/hosted-PKCE/update/recreation checks, source hashes and 209 passing unit tests; no tokens/credentials retained. See [realm guide](../../KEYCLOAK_REALM.md).
- `auth04-authentication.json`: 463 passing system tests, real Keycloak HTTP 6/6, realm 11/11, runtime 10/10, authenticated demo and quick ST-01/06/34; source/raw-report hashes and corrected initial findings. Stress telemetry is abbreviated and the complete default stress profile was not rerun. See [JWT guide](../../JWT_AUTHENTICATION.md).
- `auth05-authorization.json`: 478 passing system tests, deterministic replay races, real Keycloak permissions/isolation 10/10, runtime 10/10, authorized demo and quick ST-01/06/34, source/raw-report hashes, corrected fixture findings and verified development migration. Stress telemetry is abbreviated; default full stress remains deferred. See [resource-access guide](../../RESOURCE_AUTHORIZATION.md).
- `auth06-sqs-trust.json`: 502 passing system tests, final focused SQS 56/56, runtime 10/10 and quick ST-01/06/34; IAM policy decision/provisioning checks, accepted-work continuity after token expiry/revocation and corrected proxy setup. Includes source/raw-report hashes; stress telemetry is omitted. LocalStack does not establish live AWS IAM enforcement. See [queue trust guide](../../SQS_TRUST.md).
- `auth07-security-acceptance.json`: one successful combined system command with 502 discovered tests and 20 mandatory real-Keycloak HTTP checks. Covers expiry, permissions/isolation, complete stored-state denial comparisons, RSA rotation/retirement, cache outage, Keycloak restart and API recreation. Includes source/report hashes and corrected fixture lifetime/random-port findings. Live AWS IAM is deferred by user request. See [security acceptance](../../SECURITY_ACCEPTANCE.md).
- `auth08-local-demonstration.json`: final default and uncached real-Keycloak demos passed 11 checked steps each, plus TypeScript. Records actual setup/token/grant CLIs, explicit grants, operator/provider isolation, Keycloak recreation with fresh tokens, accepted-work recovery and final 85.00 BRL reconciliation. Includes hashes and the corrected fixed-deadline failure; event envelopes stay in ignored raw reports. See [secured local setup](../../LOCAL_AUTH_SETUP.md) and [demo guide](../../LOCAL_DEMO.md).
- `container-auth-tests.json`: 503 Linux-container component tests, 11 real-Keycloak runtime cases, 20 focused identity checks, 32 bounded quick stress cases and the four-case short authenticated load path. Records healthy persistent development API/worker startup, preserved infrastructure IDs, safe real-token smoke results, source/report hashes and the corrected preflight-command test targets. Full-scale ST-36 and AWS IAM remain deferred. See [container testing](../../CONTAINER_TESTING.md).

The continuation's 286,737-row pending list and intermediate resource/metrics samples are abbreviated to keep the repository manageable. Counts, all scenario outcomes/timings/measurements, first/last telemetry samples and original report hash remain available. Full generated logs/reports stay locally in `.stress/`, `.runtime-acceptance/`, `.demo/` and `logs/.complete-2026-12-02-*.log` files (originally captured in the project root). Amounts and identifiers here are disposable test fixtures, not production data.

The full stress run failed. The successful focused ST-06 retest does not erase its earlier failure, and the financial snapshots do not convert ST-36 into a passing result. See [the interpretation and findings](../../STRESS_TESTING.md#full-scale-run-on-2026-12-02).
