import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { ridgeAI, outOfTrainingRange as referenceRange } from "./helpers/ridgeReference.js";
import { loadModule, memoryDatabase, response, dispatch, plain } from "./helpers/runtime.js";
import { routeScenarios, routeBody, batteryTimeline } from "./helpers/scenarios.js";

// Captured from the original implementation before refactoring, then updated for four
// intended changes: (1) below the reserve the route keeping the most charge is recommended,
// (2) an unknown SoH is assumed to be 0.80 with a warning instead of 1.0, (3) SoC and used
// capacity are counted against rated capacity x SoH (0.80 assumed until a valid SoH exists),
// with the basis reported, (4) the stress score includes the route's average current and the battery temperature (25 C here).
const file = new URL("./fixtures/baseline.json", import.meta.url);
const expected = JSON.parse(await readFile(file, "utf8"));
const actual = { routes: [], battery: null };
test("route calculation text matches the reviewed version, normalizing line endings", async () => {
  const hashes = JSON.parse(await readFile(new URL("./fixtures/formula-hashes.json", import.meta.url), "utf8"));
  const source = (await readFile("src/services/routeOptimizationService.js", "utf8")).replaceAll("\r\n", "\n");
  const start = source.indexOf("    const routeCalculations =");
  const end = source.indexOf("    return {\n      success: true", start);
  assert.equal(createHash("sha256").update(source.slice(start, end)).digest("hex"), hashes.route_calculations);
});
test("frozen route response contracts, energy bands, scores, tiers and tie behavior", async () => {
  for (const scenario of routeScenarios) {
    const prisma = { user: { findUnique: async () => ({ id: "owner", role: "USER" }) }, vehicle: { findUnique: async () => ({ userId: "owner", batteryId: routeBody.batteryId, batteryCapacityKWh: 15 }) }, batteryState: { findUnique: async () => ({ estimatedSoc: scenario.soc }) }, aIPrediction: { findFirst: async () => scenario.soh === null ? null : ({ soh: scenario.soh }) }, batteryReading: { findFirst: async () => ({ temperature: 25, timestamp: new Date("2026-01-01T00:00:00Z") }) } };
    const { default: router } = await loadModule("src/routes/routeRoutes.js", { prisma, firebaseAuth: { verifyIdToken: async () => ({ uid: "firebase-owner" }) }, env: { GOOGLE_ROUTES_API_KEY: "fixture-key" }, fetch: async () => ({ ok: true, status: 200, json: async () => ({ routes: scenario.routes }) }) });
    const result = await dispatch(router, "post", "/", { headers: { authorization: "Bearer fixture-token" }, body: { ...routeBody } });
    assert.equal(result.statusCode, 200);
    actual.routes.push({ name: scenario.name, response: result.body });
  }
  assert.deepEqual(actual.routes.slice(0, 3).map((entry) => entry.response.data.recommendationLevel), ["BATTERY_SAFE", "LOW_RESERVE", "NO_FEASIBLE_ROUTE"]);
  assert.deepEqual(actual.routes, expected.routes);
});
test("battery initialization, discharge, charge, idle, long gaps and completed cycle features", async () => {
  const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
  const start = clock.now;
  const { prisma, store } = memoryDatabase(clock);
  store.vehicles.push({ batteryId: "fixture-battery" });
  // Ridge reference as the FastAPI mock: with one required cycle, each completed session now triggers SoH.
  const { createBatteryReading } = await loadModule("src/controllers/batteryController.js", { prisma, clock, ai: ridgeAI });
  const results = [];
  for (const reading of batteryTimeline) {
    clock.now = start + reading.seconds * 1000;
    const res = response();
    await createBatteryReading({ body: { batteryId: "fixture-battery", ...reading } }, res);
    assert.equal(res.statusCode, 201);
    results.push(res.body);
  }
  // Intended change (Ridge needs 1 cycle, not 10): the two completed sessions trigger a
  // prediction instead of "Need N more cycles". The fixture's 4 V / 30 C cell telemetry is
  // outside the NASA training range, so both are saved but flagged as not valid.
  // Every other field must still equal the frozen fixture.
  for (const index of [2, 8]) {
    const soh = results[index].data.automaticSoH;
    assert.equal(soh.triggered, true);
    assert.equal(soh.cycleUsed, index === 2 ? 0 : 1);
    assert.equal(soh.prediction.valid, false);
    assert.ok(soh.prediction.outOfTrainingRange.includes("voltage_mean_v"));
    assert.deepEqual(plain(soh.savedPrediction.outOfTrainingRange), plain(soh.prediction.outOfTrainingRange));
    results[index] = { ...results[index], data: { ...results[index].data, automaticSoH: expected.battery.results[index].data.automaticSoH } };
  }
  assert.equal(store.predictions.length, 2);
  actual.battery = plain({ results, state: store.states, features: store.features });
  assert.equal(store.features.length, 2);
  assert.equal(store.features[0].dischargeDurationS, 60);
  assert.equal(results[6].data.energyWh, 0);
  // Mock row ids come from one shared counter, so the two new prediction rows shift later ids.
  // Ids carry no formula meaning; compare everything else exactly.
  const withoutIds = (value) => JSON.parse(JSON.stringify(value), (key, entry) => key === "id" ? undefined : entry);
  assert.deepEqual(withoutIds(actual.battery), withoutIds(expected.battery));
});
