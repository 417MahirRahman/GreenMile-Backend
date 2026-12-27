import test from "node:test";
import assert from "node:assert/strict";
import { loadModule, dispatch, memoryDatabase } from "./helpers/runtime.js";
import { googleRoutes, routeBody } from "./helpers/scenarios.js";

const NOW = Date.parse("2026-01-01T00:00:00Z"); // the fixed clock of loadModule
const reading = (temperature, minutesAgo = 0) => ({ temperature, timestamp: new Date(NOW - minutesAgo * 60000) });

// Oldest first, as the service saves them.
function storedPredictions(rows) {
  const { prisma, store } = memoryDatabase({ now: NOW });
  rows.forEach((row, index) => store.predictions.push({ batteryId: routeBody.batteryId, predictionTime: new Date(NOW - (rows.length - index) * 60000), ...row }));
  return prisma.aIPrediction;
}

async function route({ soc, prediction, predictions, latest = reading(25), env = {}, role = "USER", body = {}, routes = googleRoutes }) {
  const prisma = { user: { findUnique: async () => ({ id: "owner", role }) }, vehicle: { findUnique: async () => ({ userId: "owner", batteryId: routeBody.batteryId, batteryCapacityKWh: 15 }) }, batteryState: { findUnique: async () => ({ estimatedSoc: soc }) }, aIPrediction: predictions ? storedPredictions(predictions) : { findFirst: async () => prediction }, batteryReading: { findFirst: async () => latest } };
  const { default: router } = await loadModule("src/routes/routeRoutes.js", { prisma, firebaseAuth: { verifyIdToken: async () => ({ uid: "firebase-owner" }) }, env: { GOOGLE_ROUTES_API_KEY: "fixture-key", ...env }, fetch: async () => ({ ok: true, status: 200, json: async () => ({ routes }) }) });
  const result = await dispatch(router, "post", "/", { headers: { authorization: "Bearer fixture-token" }, body: { ...routeBody, ...body } });
  assert.equal(result.statusCode, 200);
  return result.body.data;
}

// Report Table 5.9 / Table F.2 row 3: a worn battery moves the recommendation to the shorter route.
test("low SoC, worn battery (22% SoC, SoH 0.80) recommends Route 1 and stays BATTERY_SAFE", async () => {
  const healthy = await route({ soc: 22, prediction: { soh: 1, outOfTrainingRange: [] } });
  assert.equal(healthy.recommendedRouteIndex, 1);
  assert.equal(healthy.recommendationLevel, "BATTERY_SAFE");
  const worn = await route({ soc: 22, prediction: { soh: 0.8, outOfTrainingRange: [] } });
  assert.equal(worn.recommendedRouteIndex, 0);
  assert.equal(worn.recommendationLevel, "BATTERY_SAFE");
  assert.equal(worn.routes[0].projectedArrivalSoc, 20.56);
  assert.equal(worn.routes[1].projectedArrivalSoc, 19.92);
  assert.equal(worn.routes[1].reserveSafe, false);
});

const batteryFields = ["projectedSocDrop", "projectedArrivalSoc", "reservePenalty", "depletionRatio", "healthAdjustedLoad", "averageCRate", "currentStress", "batteryStressScore", "finalScore", "feasible", "reserveSafe", "safeForBattery"];

test("without a valid SoH, no battery value is invented and no route is recommended", async () => {
  for (const prediction of [null, { soh: 0.5, outOfTrainingRange: ["voltage_mean_v"] }]) {
    const data = await route({ soc: 22, prediction });
    assert.equal(data.recommendationLevel, "HEALTH_UNKNOWN");
    assert.equal(data.recommendedRouteIndex, null);
    assert.match(data.recommendationMessage, /complete one discharge cycle/i);
    for (const key of ["soh", "sohPercent", "effectiveBatteryWh", "availableBatteryWh"]) assert.equal(data.battery[key], null, key);
    assert.equal(data.battery.sohSource, "unavailable");
    assert.match(data.battery.sohWarning, /one complete discharge cycle/);
    assert.equal(data.realBatteryValues.soh, null);
    for (const item of data.routes) {
      assert.equal(item.recommended, false);
      for (const key of batteryFields) assert.equal(item[key], null, key);
    }
  }
});

test("without a valid SoH, the routes still show time, energy and traffic", async () => {
  const known = await route({ soc: 90, prediction: { soh: 0.9 } });
  const unknown = await route({ soc: 90, prediction: null });
  assert.equal(unknown.routes.length, known.routes.length);
  for (const key of ["durationSeconds", "distanceKm", "estimatedEnergyWh", "trafficStressScore", "timeScore", "energyScore"]) {
    assert.deepEqual(unknown.routes.map((item) => item[key]), known.routes.map((item) => item[key]), key);
  }
});

test("a valid SoH estimate is used, without a warning", async () => {
  for (const prediction of [{ soh: 0.5, outOfTrainingRange: [] }, { soh: 0.5 }]) {
    const data = await route({ soc: 22, prediction });
    assert.equal(data.battery.soh, 0.5);
    assert.equal(data.battery.sohSource, "prediction");
    assert.equal(data.battery.sohWarning, null);
    assert.equal(data.realBatteryValues.soh, 0.5);
  }
});

test("a validation SoH makes the recommendation available, so no warning is shown", async () => {
  const env = { GREENMILE_VALIDATION_ENABLED: "true" };
  const data = await route({ soc: 90, prediction: null, env, role: "ADMIN", body: { testBattery: { soh: 0.9 } } });
  assert.equal(data.battery.soh, 0.9);
  assert.equal(data.battery.sohSource, "validation-test");
  assert.equal(data.battery.sohWarning, null);
  assert.equal(data.recommendationLevel, "BATTERY_SAFE");
});

test("below the reserve, the route that keeps the most charge is recommended", async () => {
  const data = await route({ soc: 22, prediction: { soh: 0.5 } });
  assert.equal(data.recommendationLevel, "LOW_RESERVE");
  assert.equal(data.recommendedRouteIndex, 0);
  assert.equal(data.routes[0].projectedArrivalSoc, Math.max(...data.routes.map((item) => item.projectedArrivalSoc)));
  assert.ok(data.routes[0].finalScore > data.routes[1].finalScore, "the lower score alone would pick Route 2");
});

test("when no route is feasible, the route needing the least energy is recommended", async () => {
  const data = await route({ soc: 0.5, prediction: { soh: 0.5 } });
  assert.equal(data.recommendationLevel, "NO_FEASIBLE_ROUTE");
  assert.equal(data.routes[data.recommendedRouteIndex].estimatedEnergyWh, Math.min(...data.routes.map((item) => item.estimatedEnergyWh)));
});

// Report Eq. 3.30: B = clip(F_T x (0.30 D + 0.15 L + 0.15 I) + 0.25 P_R + 0.15 T_s)
const healthy = { soh: 0.95, outOfTrainingRange: [] };

test("average current of a route is its power over the usable battery energy, full stress at 1C", async () => {
  const data = await route({ soc: 90, prediction: healthy });
  // Route 2: 250 Wh in 0.1 h = 2,500 W; 2,500 / 14,250 Wh = 0.1754C
  assert.equal(data.routes[1].averageCRate, 0.1754);
  assert.equal(data.routes[1].currentStress, 0.1754);
  // 16 km in 100 s would need far more than 1C, so the stress is capped.
  const [fast] = (await route({ soc: 90, prediction: healthy, routes: [{ distanceMeters: 16000, duration: "100s", staticDuration: "100s" }] })).routes;
  assert.ok(fast.averageCRate > 1);
  assert.equal(fast.currentStress, 1);
  const [still] = (await route({ soc: 90, prediction: healthy, routes: [{ distanceMeters: 0, duration: "0s" }] })).routes;
  assert.equal(still.averageCRate, 0);
});

test("the stress score combines depletion, load, current, reserve and traffic, worked by hand", async () => {
  const [, second] = (await route({ soc: 90, prediction: healthy })).routes;
  const d = 250 / 14250, traffic = 60 / 300;
  assert.equal(second.batteryStressScore, Number((0.3 * d + 0.15 * (d / 0.95) + 0.15 * (2500 / 14250) + 0.15 * traffic).toFixed(4)));
});

test("battery heat multiplies the battery-use terms: 1.0 up to 25 C, 1.5 at 35 C, 2.0 from 45 C", async () => {
  const at = async (temperature) => (await route({ soc: 90, prediction: healthy, latest: reading(temperature) }));
  const cool = await at(25);
  for (const [temperature, factor] of [[10, 1], [25, 1], [35, 1.5], [45, 2], [60, 2]]) {
    const data = await at(temperature);
    assert.equal(data.battery.temperatureStressFactor, factor);
    assert.equal(data.battery.temperatureC, temperature);
    assert.equal(data.battery.temperatureSource, "sensor");
    assert.equal(data.battery.temperatureWarning, null);
    // Traffic is outside the multiplier, so only the rest scales.
    data.routes.forEach((item, index) => {
      const traffic = 0.15 * item.trafficStressScore;
      assert.ok(Math.abs((item.batteryStressScore - traffic) - factor * (cool.routes[index].batteryStressScore - traffic)) < 0.0003);
    });
  }
});

test("with a missing, old or impossible temperature, battery heat is left out of the score", async () => {
  const cool = await route({ soc: 90, prediction: healthy, latest: reading(25) });
  // -127 C and 85 C are the DS18B20 disconnected and power-on values.
  for (const latest of [null, reading(25, 61), reading(-127), reading(85), reading(NaN)]) {
    const data = await route({ soc: 90, prediction: healthy, latest });
    assert.equal(data.battery.temperatureC, null);
    assert.equal(data.battery.temperatureSource, "unavailable");
    assert.equal(data.battery.temperatureStressFactor, null);
    assert.match(data.battery.temperatureWarning, /heat is not included/);
    // Without the heat multiplier, the rest of the score is unchanged.
    assert.deepEqual(data.routes.map((item) => item.batteryStressScore), cool.routes.map((item) => item.batteryStressScore));
    assert.equal(data.recommendationLevel, "BATTERY_SAFE");
  }
  assert.equal((await route({ soc: 90, prediction: healthy, latest: reading(25, 60) })).battery.temperatureSource, "sensor");
});

test("a short discharge that gives a flagged SoH does not remove the recommendation", async () => {
  const flagged = { soh: 0.3, outOfTrainingRange: ["voltage_min_v"] };
  const data = await route({ soc: 22, predictions: [{ soh: 1, outOfTrainingRange: [] }, { soh: 0.8, outOfTrainingRange: [] }, flagged, flagged] });
  assert.equal(data.battery.soh, 0.8); // the newest valid one, not the first
  assert.equal(data.battery.sohSource, "prediction");
  assert.equal(data.recommendationLevel, "BATTERY_SAFE");
  assert.equal(data.recommendedRouteIndex, 0);
  const none = await route({ soc: 22, predictions: [flagged] });
  assert.equal(none.recommendationLevel, "HEALTH_UNKNOWN");
});
