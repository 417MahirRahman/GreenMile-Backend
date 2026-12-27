import test from "node:test";
import assert from "node:assert/strict";
import { ridgeAI, outOfTrainingRange as referenceRange } from "./helpers/ridgeReference.js";
import { loadModule, memoryDatabase, plain, response } from "./helpers/runtime.js";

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
  store.features.push({ batteryId: "A", cycleNumber: 0, cycleInputRaw: 0, voltageMeanV: 3.5, voltageMinV: 2.4, currentAbsMeanA: 2, temperatureMeanC: 32.5, temperatureMaxC: 39.9, dischargeDurationS: 3000 });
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
test("batched demo writes exactly what per-reading ingestion would, continues across batches, and predicts in parallel", async () => {
  const clock = { now: Date.parse("2026-01-01") };
  const strip = (rows) => plain(rows).map(({ id, ...row }) => row);
  // Reference: the same samples sent one by one through the normal transactional pipeline.
  const reference = memoryDatabase(clock);
  const { processBatteryReading } = await loadModule("src/services/batteryProcessingService.js", { prisma: reference.prisma, clock });
  const batteryId = "greenmile-demo:guest";
  const { demoSample } = await loadModule("src/services/demoService.js", { prisma: {} });
  const run = async (startMs, cycles, prior) => {
    for (let cycle = 0; cycle < cycles; cycle++) for (let sample = 0; sample <= 8; sample++) {
      await processBatteryReading({ batteryId, ...demoSample(sample, prior + cycle), ratedCapacityMah: 2000, initialSoc: 90 }, { now: new Date(startMs + (cycle * 270 + sample * 30) * 1000), simulated: true });
    }
  };
  let inFlight = 0, peak = 0;
  const slowAI = { ...ridgeAI, predictSoH: async (input) => { inFlight++; peak = Math.max(peak, inFlight); await new Promise((done) => setTimeout(done, 20)); inFlight--; return ridgeAI.predictSoH(input); } };
  const { prisma, store } = memoryDatabase(clock);
  const { simulateCycles } = await loadModule("src/services/demoService.js", { prisma, clock, ai: slowAI });
  const guest = { id: "guest", role: "GUEST" };
  await simulateCycles(guest, 4);
  assert.equal(store.predictions.length, 4);
  // Session 1 has no SoH yet, so SoC uses the rated capacity; its prediction sets the usable capacity for the rest of the batch.
  await run(clock.now - 4 * 270000, 1, 0);
  reference.store.predictions.push(store.predictions[0]);
  await run(clock.now - 3 * 270000, 3, 1);
  // The next batch starts from the newest saved prediction.
  reference.store.predictions.push(...store.predictions.slice(1));
  clock.now += 4 * 270000 + 1000;
  const second = await simulateCycles(guest, 2); await run(clock.now - 2 * 270000, 2, 4);
  assert.equal(peak, 3);
  assert.deepEqual(plain(second.results.map((result) => result.cycleFeature.cycleNumber)), [4, 5]);
  assert.deepEqual(strip(store.readings).map(({ timestamp, ...row }) => row), strip(reference.store.readings).map(({ timestamp, ...row }) => row));
  assert.deepEqual(store.readings.map((row) => +row.timestamp), reference.store.readings.map((row) => +row.timestamp));
  assert.deepEqual(strip(store.features), strip(reference.store.features));
  const { id, timestamp, ...state } = plain(store.states[0]);
  const { id: _id, timestamp: _t, ...expectedState } = plain(reference.store.states[0]);
  assert.deepEqual(state, expectedState);
  // Latest saved prediction belongs to the newest cycle.
  const latest = [...store.predictions].sort((a, b) => b.predictionTime - a.predictionTime)[0];
  const { toModelFeatures } = await loadModule("src/services/sohPredictionService.js", { prisma: {} });
  assert.equal(latest.soh, (await ridgeAI.predictSoH({ batteryId, features: toModelFeatures(store.features.at(-1)) })).predictedSoH);
});
test("a new demo battery uses its own SoH after session 1 and ends above the 20% reserve", async () => {
  const clock = { now: Date.parse("2026-01-01") };
  const { prisma, store } = memoryDatabase(clock);
  let calls = 0;
  const countingAI = { ...ridgeAI, predictSoH: async (input) => { calls++; return ridgeAI.predictSoH(input); } };
  const { simulateCycles } = await loadModule("src/services/demoService.js", { prisma, clock, ai: countingAI });
  await simulateCycles({ id: "guest", role: "GUEST" }, 10);
  assert.equal(calls, 10); // the first prediction is reused, not requested twice
  assert.equal(store.predictions.length, 10);
  const soc = store.readings.map((row) => row.soc);
  assert.ok(soc.every((value, index) => !index || value <= soc[index - 1]));
  const session1 = store.readings[8].cycleCount * 2000; // mAh given in session 1
  const later = store.states[0].totalDischargedCapacityMah - session1;
  const expected = 90 - (session1 / 2000) * 100 - (later / (2000 * store.predictions[0].soh)) * 100;
  assert.ok(Math.abs(soc.at(-1) - expected) < 1e-6, `${soc.at(-1)} should be ${expected}`);
  assert.ok(soc.at(-1) > 20);
});
test("demo keeps readings when the SoH service is down and reports the failure", async () => {
  const clock = { now: Date.parse("2026-01-01") };
  const { prisma, store } = memoryDatabase(clock);
  const downAI = { checkAIHealth: async () => { throw new Error("down"); }, predictSoH: async () => { throw new Error("down"); } };
  const { simulateCycles } = await loadModule("src/services/demoService.js", { prisma, clock, ai: downAI });
  const result = await simulateCycles({ id: "guest", role: "GUEST" }, 2);
  assert.equal(store.readings.length, 18);
  assert.equal(store.features.length, 2);
  assert.equal(store.predictions.length, 0);
  assert.ok(result.results.every((entry) => entry.automaticSoH.error));
});

test("the dashboard SoH stays at the last valid estimate after a flagged one, and is empty only without any valid one", async () => {
  const clock = { now: Date.parse("2026-01-01") };
  const { prisma, store } = memoryDatabase(clock);
  const { getLatestSoHPrediction } = await loadModule("src/controllers/aiController.js", { prisma, clock });
  const latest = async () => { const res = response(); await getLatestSoHPrediction({ query: { batteryId: "A" } }, res); return res; };
  assert.equal((await latest()).statusCode, 404);
  const save = (soh, outOfTrainingRange, minute) => store.predictions.push({ batteryId: "A", soh, outOfTrainingRange, predictionTime: new Date(clock.now + minute * 60000) });
  save(0.3, ["voltage_min_v"], 0);
  const flagged = (await latest()).body.data;
  assert.equal(flagged.valid, false);
  assert.equal(flagged.displaySoHPercent, null);
  save(0.9, [], 1);
  save(0.4, ["voltage_min_v"], 2);
  const kept = (await latest()).body.data;
  assert.equal(kept.valid, true);
  assert.equal(kept.displaySoHPercent, 90);
});
