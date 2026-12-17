import test from "node:test";
import assert from "node:assert/strict";
import { ridgeAI, outOfTrainingRange as referenceRange } from "./helpers/ridgeReference.js";
import { loadModule, memoryDatabase, plain } from "./helpers/runtime.js";

test("SoH uses the newest single cycle and exact five-feature contract, then saves real result with range flag", async () => {
  const clock = { now: Date.parse("2026-01-01") };
  const { prisma, store } = memoryDatabase(clock);
  for (let n = 0; n < 12; n++) store.features.push({ batteryId: "A", cycleNumber: n, cycleInputRaw: n, voltageMeanV: 4 + n / 100, voltageMinV: 3.8, currentAbsMeanA: 2, temperatureMeanC: 29, temperatureMaxC: 30, dischargeDurationS: 210 });
  let payload;
  const { predictFromCycleFeatures } = await loadModule("src/services/sohPredictionService.js", { prisma, clock, ai: { predictSoH: async (input) => { payload = plain(input); return { predictedSoH: 0.91, predictedSoHPercent: 91, outOfTrainingRange: ["voltage_mean_v"], modelVersion: "2.0" }; } } });
  const result = await predictFromCycleFeatures("A");
  assert.equal(result.cycleUsed, 11);
  assert.deepEqual(payload.features, { voltage_mean_v: 4.11, voltage_min_v: 3.8, current_abs_mean_a: 2, temperature_mean_c: 29, temperature_max_c: 30 });
  assert.equal(payload.batteryId, "A");
  assert.equal(result.savedPrediction.soh, 0.91);
  assert.deepEqual(result.savedPrediction.outOfTrainingRange, ["voltage_mean_v"]);
  assert.equal(result.savedPrediction.modelVersion, "2.0");
  assert.equal(store.predictions.length, 1);
});
test("SoH is ready after the first completed cycle, not the tenth", async () => {
  const clock = { now: Date.parse("2026-01-01") };
  const { prisma, store } = memoryDatabase(clock);
  const { predictFromCycleFeatures } = await loadModule("src/services/sohPredictionService.js", { prisma, clock, ai: ridgeAI });
  assert.deepEqual(plain(await predictFromCycleFeatures("A")), { readyForPrediction: false, availableCycles: 0, requiredCycles: 1, remainingCycles: 1 });
  store.features.push({ batteryId: "A", cycleNumber: 0, cycleInputRaw: 0, voltageMeanV: 3.5, voltageMinV: 2.4, currentAbsMeanA: 1.85, temperatureMeanC: 32.5, temperatureMaxC: 39.9, dischargeDurationS: 3000 });
  const result = await predictFromCycleFeatures("A");
  assert.equal(result.readyForPrediction, true);
  assert.equal(result.prediction.valid, true);
  assert.deepEqual(result.savedPrediction.outOfTrainingRange, []);
});
test("invalid AI features and SoH are rejected before persistence", async () => {
  const { validateAIFeatures, validateSoH } = await loadModule("src/utils/validation.js");
  assert.throws(() => validateAIFeatures({}));
  assert.throws(() => validateAIFeatures([]));
  assert.throws(() => validateAIFeatures({ voltage_mean_v: 3.5, voltage_min_v: 2.4, current_abs_mean_a: 1.8, temperature_mean_c: 32 }));
  assert.doesNotThrow(() => validateAIFeatures({ voltage_mean_v: 3.5, voltage_min_v: 2.4, current_abs_mean_a: 1.8, temperature_mean_c: 32, temperature_max_c: 40 }));
  for (const predictedSoH of [null, "Infinity", -0.1, 1.1, true]) assert.throws(() => validateSoH({ predictedSoH }, "A"));
  assert.throws(() => validateSoH({ predictedSoH: 0.9, batteryId: "B" }, "A"));
  assert.throws(() => validateSoH({ predictedSoH: 0.9, outOfTrainingRange: "voltage_mean_v" }, "A"));
});
test("profile upsert is idempotent, cannot grant roles, upgrades GUEST, handles uniqueness races/conflicts", async () => {
  const identity = { uid: "uid", email: "user@example.test", name: "user", isAnonymous: false, role: "ADMIN" };
  let role = "USER", creates = [], collision = false, existing = true;
  const prisma = { user: { upsert: async (args) => { creates.push(args.create); if (collision) throw { code: "P2002" }; return { id: "owner", role, vehicles: [] }; }, findUnique: async () => existing ? { id: "owner", role, vehicles: [] } : null, update: async ({ data }) => ({ id: "owner", role: data.role, vehicles: [] }) } };
  const { loadOrCreateUser } = await loadModule("src/services/userService.js", { prisma });
  await loadOrCreateUser(identity); await loadOrCreateUser(identity);
  assert.equal(creates[0].role, "USER");
  await loadOrCreateUser({ ...identity, isAnonymous: true }); assert.equal(creates[2].role, "GUEST");
  role = "GUEST"; assert.equal((await loadOrCreateUser(identity)).role, "USER");
  role = "ADMIN"; assert.equal((await loadOrCreateUser(identity)).role, "ADMIN");
  collision = true; assert.equal((await loadOrCreateUser(identity)).id, "owner");
  existing = false; await assert.rejects(loadOrCreateUser(identity), (error) => error.status === 409);
});
test("demo runs chronological normal ingestion; every completed cycle gives a valid, gradually falling Ridge SoH", async () => {
  const clock = { now: Date.parse("2026-01-01") };
  const { prisma, store } = memoryDatabase(clock);
  store.vehicles.push({ batteryId: "real-battery", userId: "other", batteryCapacityKWh: 20 });
  let payload;
  const { simulateCycles, ensureDemoVehicle } = await loadModule("src/services/demoService.js", { prisma, clock, ai: { ...ridgeAI, predictSoH: async (input) => { payload = plain(input); return ridgeAI.predictSoH(input); } } });
  const guest = { id: "guest", role: "GUEST" };
  const first = await ensureDemoVehicle(guest);
  assert.equal((await ensureDemoVehicle(guest)).id, first.id);
  const result = await simulateCycles(guest, 10);
  assert.equal(result.cyclesCompleted, 10);
  assert.equal(result.readingsGenerated, 90);
  assert.equal(store.features.length, 10);
  assert.equal(store.predictions.length, 10);
  assert.deepEqual(Object.keys(payload.features), ["voltage_mean_v", "voltage_min_v", "current_abs_mean_a", "temperature_mean_c", "temperature_max_c"]);
  // Demo telemetry stays inside the training range, so every prediction is valid (report Section 4.13).
  assert.ok(store.predictions.every((row) => row.outOfTrainingRange.length === 0));
  const soh = store.predictions.map((row) => row.soh);
  assert.ok(soh.every((value, index) => value > 0.8 && value < 1 && (!index || value < soh[index - 1])));
  assert.ok(store.readings.every((row, index) => row.batteryId === first.batteryId && row.timestamp <= new Date(clock.now) && (!index || row.timestamp > store.readings[index - 1].timestamp)));
  assert.equal(store.readings.at(-1).current, 0);
  assert.ok(store.features.every((row) => row.dischargeDurationS === 210 && row.voltageMinV < row.voltageMeanV));
  assert.ok(store.states[0].totalDischargedCapacityMah > 0);
  await assert.rejects(simulateCycles(guest, 1), (error) => error.status === 409);
  await assert.rejects(simulateCycles({ id: "real", role: "USER" }), (error) => error.status === 403);
  await assert.rejects(simulateCycles(guest, 11), (error) => error.status === 400);
  assert.equal(store.vehicles[0].batteryId, "real-battery");
});
test("demo profile stays inside the training range up to its age cap", async () => {
  const { demoSample } = await loadModule("src/services/demoService.js", { prisma: {} });
  const outOfTrainingRange = referenceRange;
  const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
  for (const age of [0, 1, 10, 30, 55, 200]) {
    const samples = Array.from({ length: 8 }, (_, sample) => demoSample(sample, age));
    const features = { voltage_mean_v: mean(samples.map((s) => s.voltageValue)), voltage_min_v: Math.min(...samples.map((s) => s.voltageValue)), current_abs_mean_a: mean(samples.map((s) => Math.abs(s.currentValue))), temperature_mean_c: mean(samples.map((s) => s.temperatureValue)), temperature_max_c: Math.max(...samples.map((s) => s.temperatureValue)) };
    assert.deepEqual(plain(outOfTrainingRange(features)), [], `age ${age}`);
    assert.equal(demoSample(8, age).currentValue, 0);
  }
});
test("upstream timeout covers stalled requests and clears timers", async () => {
  const { requestJSON } = await loadModule("src/utils/upstream.js", { fetch: (url, { signal }) => new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(new Error("Aborted")))) });
  await assert.rejects(requestJSON("http://fixture", {}, 5), (error) => error.status === 504);
});
test("Google preserves payload/field mask and secondary-key fallback only for 429", async () => {
  for (const initialStatus of [429, 403]) {
    const calls = [];
    const { getGoogleRoutes } = await loadModule("src/services/googleRoutesService.js", { fetch: async (url, options) => { calls.push({ url, options }); const status = calls.length === 1 ? initialStatus : 200; return { ok: status === 200, status, json: async () => ({ routes: [] }) }; } });
    await getGoogleRoutes({ apiKeys: ["first", "second"], originLatitude: 1, originLongitude: 2, destinationLatitude: 3, destinationLongitude: 4 });
    assert.equal(calls.length, initialStatus === 429 ? 2 : 1);
    const body = JSON.parse(calls[0].options.body);
    assert.equal(body.routingPreference, "TRAFFIC_AWARE");
    assert.deepEqual(body.extraComputations, ["TRAFFIC_ON_POLYLINE"]);
    assert.equal(calls[0].options.headers["X-Goog-Api-Key"], "first");
    assert.ok(calls[0].options.headers["X-Goog-FieldMask"].includes("routes.travelAdvisory.speedReadingIntervals"));
  }
});
test("JS Ridge reference used by tests matches the exported model file", async () => {
  const { readFile } = await import("node:fs/promises");
  const { RIDGE_MODEL } = await import("./helpers/ridgeSoHModel.js");
  const served = JSON.parse(await readFile(new URL("./fixtures/greenmile_ridge_soh.json", import.meta.url), "utf8"));
  assert.deepEqual(plain(RIDGE_MODEL), served);
});
