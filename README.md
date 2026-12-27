# GreenMile Backend

Express/Prisma backend for Firebase-authenticated, battery-aware EV routing.

## Local development

Run commands in `F:\Capstone-Project\EV-Routes-Map-Backend` with a Node version supported by the installed Vite/Prisma dependencies (Node 22.12+ is one supported option).

```powershell
npm run dev
npm start
npm test
```

`dev` watches the backend, `start` runs `src/server.js`, and `test` runs dependency-free Node tests. Existing installed Express/CORS are used by the HTTP smoke test. Tests mock Prisma, Firebase Admin and upstream calls: they do not load `.env`, contact production services, run migrations or alter database data. The HTTP test binds an ephemeral loopback port and closes it afterward.

The VM-based test harness requires `--experimental-vm-modules`, already included in `npm test`. Node emits an experimental-feature warning. The real Express smoke test may also emit a Promise-like-handler warning because handlers are evaluated in a separate VM realm; normal production imports do not use that harness.

## Architecture and preserved behavior

`server.js` starts the listener; `app.js` mounts existing routes plus the demo router. Controllers handle HTTP boundaries. Services handle optimization, Google requests, battery transactions, legacy cycle aggregation, shared SoH prediction, user profiles and isolated demo simulation. Prisma remains the data layer without per-model repository wrappers.

Frozen response fixtures were captured before production refactoring. They cover energy speed bands, traffic stress, relative normalization, battery stress, scoring, feasibility, recommendation tiers, ties and a missing SoH. Battery fixtures cover initialization, positive/negative/idle currents, integration, EFC, energy, long gaps and completed cycle features. Do not regenerate these expectations to conceal a regression.

Route energy, time and energy scores, rounding and penalties are unchanged. Four rules were changed on purpose, and the fixtures were updated for them:

- **Low charge:** when no route keeps the reserve (`LOW_RESERVE`) or none is feasible (`NO_FEASIBLE_ROUTE`), the route that uses the least energy, and so keeps the most charge, is recommended. The lowest score decides only among battery-safe routes.
- **Unknown SoH:** no SoH value is invented. Without a valid prediction, the routes are returned with time, distance, energy and traffic only: battery values are `null`, `recommendationLevel` is `HEALTH_UNKNOWN`, `recommendedRouteIndex` is `null`, and `battery.sohWarning` tells the driver that one complete discharge cycle within the training conditions is needed. `battery.sohSource` is `prediction`, `unavailable` or `validation-test`.
- **SoC:** charge is counted against rated capacity x latest valid SoH, so a worn cell reaches 0% when it is really empty. Until a valid SoH exists, SoC is relative to the rated capacity; `socCalculation.capacityBasis` says which one applied (`rated-x-soh` or `rated`). When the first valid SoH arrives, the SoC percentage does not jump; only later changes use the new capacity. EFC still uses the rated capacity.

- **Stress score:** `B = clip(F_T x (0.30 D + 0.15 L + 0.15 I) + 0.25 P_R + 0.15 T_s)`. `I` is the route's estimated average C-rate (energy / usable battery energy / hours; 1C or more counts as 1). `F_T` is battery heat: 1.0 up to 25 °C, rising to 2.0 at 45 °C. It uses the latest reading of the battery; if that is missing, older than 60 minutes or implausible, heat is left out of the score (no multiplier) and the response has `battery.temperatureSource: "unavailable"` and a `battery.temperatureWarning`. The weights are design choices.

Numeric route settings now honour an explicit 0 (previously `EV_AUXILIARY_POWER_W=0` silently became 200 W).

## SoH model (Ridge regression)

SoH comes from the GreenMile-SoH-API FastAPI service (`AI_SERVICE_URL`), which serves the Ridge regression model selected in the report (Sections 3.9 to 3.12). After every completed discharge session the backend sends the five physical features of that **one** cycle (`voltage_mean_v`, `voltage_min_v`, `current_abs_mean_a`, `temperature_mean_c`, `temperature_max_c`) as `{ batteryId, features }` to `POST /predict/soh`. SoH is therefore available after the first completed session. Since model version 3.0 the mean current is only a check (1.9 to 2.1 A) and the other four are model inputs. Cycle number and duration are still stored for the dashboard but are not model inputs.

The service returns `outOfTrainingRange`. Predictions are stored with that list (`AIPrediction.outOfTrainingRange`, migration `20261217220000_add_soh_range_flag`). `GET /api/ai/soh/latest` adds `valid` and `displaySoHPercent` (null when flagged). Routing, SoC and the dashboard use the latest **valid** prediction, so a flagged estimate from a short discharge does not hide an earlier valid one. Until a battery has a valid prediction, no route is recommended and a warning is returned. `POST /api/ai/soh` (research only) now takes `{ batteryId, features }`.

`scripts/routeSensitivity.js` recomputes report Tables 5.7 to 5.10 with the real `optimizeRoutes()` on the fixture routes, and runs the 1,001 sets of battery-stress weights on them at 25 °C and 45 °C (report Section 5.6). Run it with `node scripts/routeSensitivity.js`; it needs no keys or database. `scripts/stressWeightTest.js` varies the five battery-stress weights on eight constructed two-route cases (report Tables 5.11 and 5.12); it changes the weights only in a temporary copy, never in the live service. `results/` holds the evening and night runs of the Dhaka test (report Table 5.13); `node scripts/dhakaTrips.js summary` prints their totals without a key or a request to Google. Normal route capacity comes from the authenticated user's resolved vehicle. The global capacity remains a default for direct service/research calls, never a fallback for invalid normal vehicle capacity.

## User-facing authorization

Send `Authorization: Bearer <Firebase ID token>` to auth, vehicle, battery reads, cycle-feature reads, AI latest/auto and route endpoints. Call `GET /api/auth/me` to create/load the Prisma profile first. Battery operations resolve the vehicle and require its `userId` to match the authenticated profile. Missing and foreign batteries both return 404.

`POST /api/battery/readings` is the ESP32 device path. When `DEVICE_API_KEY` is set on the server, the device must send it in the `X-Device-Key` header (401 otherwise); when unset the endpoint stays open as before. `GET /api/battery/device-ping` lets the device check Wi-Fi, HTTPS and its key. A working ESP32 sketch is in `firmware/greenmile_esp32_uploader/` (HTTPS via WiFiClientSecure, JSON content type, 30 s interval). The sketch encrypts the connection but does not verify the server certificate (`setInsecure()`); use `setCACert()` in production. The batteryId must belong to an existing vehicle. A caller-supplied timestamp is ignored; normal ingestion uses server time. A shared key is still not per-device provisioning.

Public `/` and `/api/ai/health` remain available. `POST /api/users` now returns 410 directing callers to Firebase; database password registration is not restored. The legacy route file was retained.

Profile creation is idempotent by Firebase UID. A uniqueness race reloads the winning profile. An email owned by another UID/legacy profile returns 409 and requires explicit account-linking review; the backend never links accounts merely because their emails match. A verified permanent Firebase identity upgrades a GUEST profile to USER. ADMIN/DEMO roles cannot be assigned through request bodies.

## Research validation

`testBattery`, `testWeights`, manual `/api/ai/soh` and legacy `/api/battery/cycle-features/aggregate` require **both**:

- Server environment `GREENMILE_VALIDATION_ENABLED=true`.
- A Firebase token whose existing Prisma profile has role `ADMIN`, owning the targeted battery.

Validation is off by default. No administrator was created or database role changed during implementation. Do not send secret tokens in URLs or commit them.

The six existing `scripts/validate*.js` retain their scenarios and calculations. They accept:

- `GREENMILE_RESEARCH_TOKEN`: Firebase ID token supplied through the process environment.
- `GREENMILE_RESEARCH_BATTERY_ID`: optional owned research battery; defaults to `battery-001`.
- `GREENMILE_ROUTE_API_URL`: optional API URL; defaults to the existing localhost endpoint.

Use a 15 kWh research vehicle when reproducing the original global-capacity baseline. Scripts call live routing APIs and consume quota; they were not executed during implementation. `seedCycleFeatures.js` remains untouched and writes synthetic features directly: use only against an explicitly isolated research database, never as the simulator.

Manual aggregation retains its legacy integer-EFC selection semantics for compatibility. It is restricted research functionality, not the normal session-based feature pipeline.

## Guest/demo foundation and simulator

The current schema supports isolation without migrations. These authenticated endpoints accept only existing GUEST, DEMO or ADMIN profiles:

| Endpoint | Body | Behavior |
|---|---|---|
| `POST /api/demo/vehicle` | `{}` | Idempotently creates/returns the caller's dedicated demo vehicle. |
| `POST /api/demo/simulate-cycle` | `{ "cycles": 1 }` | Creates the demo vehicle if needed and processes one discharge session. |
| `POST /api/demo/simulate-cycle` | `{ "cycles": 10 }` | Optional bounded ten-session batch, showing SoH falling over cycles. |

The target is derived from the authenticated profile: `greenmile-demo:<Prisma user ID>`. Ordinary vehicle creation cannot claim this reserved prefix. Caller-supplied `batteryId`, `vehicleId` or `userId` is rejected. Even ADMIN simulation is confined to that administrator's own dedicated demo vehicle.

Each session produces eight readings at about 2 A discharge and a final idle reading, at 30-second intervals, with NASA-like voltage and temperature inside the Ridge model's training range, so the demo yields a valid SoH. Later demo cycles lower voltage and raise temperature slightly, so demo SoH falls gradually (about 0.99 to 0.89, capped). This is still simulated telemetry, not a calibrated 15 kWh pack model. A demo vehicle uses the existing 15 kWh prototype capacity; illustrative cell integration initializes at 2,000 mAh and 90% SoC. A new demo battery counts SoC against the rated capacity in session 1 and uses its own predicted SoH from session 2, so ten sessions end at about 24% SoC. Completed discharge sessions are not asserted to be full EFCs.

The simulator runs every reading through the same `processBatteryReading` pipeline as real devices, but against an in-memory batch: the whole run is then written in one database transaction (state update, `createMany` for readings and cycle features), with an optimistic check that no other writer moved the battery's clock in the meantime. The rows are identical to per-reading ingestion (covered by a test). It then asks the SoH service for one Ridge prediction per completed session, in parallel, and saves the valid results together with increasing timestamps so the latest SoH is the newest session's. AI persistence occurs only after the model returns a valid result. AI unavailability leaves the saved readings/features in place and reports prediction unavailability.

Speed: the old loop made roughly 600 sequential database round trips and 10 sequential SoH calls (each with a 15 s timeout, so a sleeping Render instance could cost minutes). A 10-session batch now needs about 10 round trips. Measured locally against PostgreSQL behind an 80 ms round-trip delay and the real FastAPI service: 41.3 s before, 0.8 s after, with the same 90 readings, 10 cycles and 10 SoH values. The simulator starts a health check to wake the SoH service before preparing the readings and allows it up to 75 s to boot; for a new demo battery the readings are saved after that wait, because session 2 onwards needs the first SoH; the frontend also pings `/api/ai/health` when the demo controls appear.

Simulation dates are historical, strictly chronological and never in the future. An existing recent state returns 409 until enough wall time has elapsed for the next batch (approximately four minutes for another single session). Requests cannot move battery time backwards. A process-local guard prevents overlapping simulations for one demo battery. It is not a distributed lock.

The demo endpoints write data only when they are called. The website calls them from its demo controls, so demo vehicles and readings are stored in the live database under the reserved prefix.

## Validation and upstream safety

Identifiers must be non-empty strings; numbers must be finite, with valid coordinates and positive capacities. Cycle-feature query limits are integers from 1 to 100. AI input is one object with the five finite numeric features; model output must be fractional SoH in [0, 1] with an array range flag. An upstream battery identity, if returned, must match the request.

Google and FastAPI requests have a 15-second per-request timeout covering headers and JSON reading. The existing Google secondary-key fallback on HTTP 429 is preserved; no ingestion retry was introduced. Errors sent to clients do not include raw database invocations or upstream credential-bearing details. Logs report error names/codes instead of full exception objects.

## Configuration and remaining production concerns

Existing `DATABASE_URL`, Firebase Admin fields, Google Routes keys, `AI_SERVICE_URL`, `PORT` and research model settings remain in use. No `.env`, credential, Firebase project, Google key, Prisma connection or model configuration was edited. Never print or commit their values.

Before production deployment, review raw-device authentication, proof of battery possession, per-battery concurrent ingestion/locking, distributed simulation exclusion, request rate limits, CORS origins, readiness/graceful shutdown, telemetry/prediction freshness, guest cleanup, and cross-service integration. The deployed system has been used with its real services: the backend on Vercel stores data in Supabase PostgreSQL, gets SoH from the FastAPI service on Render, and has received live readings from the ESP32. The automated tests still mock these services. No load test has been done. CORS remains permissive to preserve current configuration.
