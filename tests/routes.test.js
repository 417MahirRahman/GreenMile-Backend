import test from "node:test";
import assert from "node:assert/strict";
import { loadModule, dispatch } from "./helpers/runtime.js";
import { googleRoutes, routeBody } from "./helpers/scenarios.js";

async function route({ soc, prediction, env = {}, role = "USER", body = {} }) {
  const prisma = { user: { findUnique: async () => ({ id: "owner", role }) }, vehicle: { findUnique: async () => ({ userId: "owner", batteryId: routeBody.batteryId, batteryCapacityKWh: 15 }) }, batteryState: { findUnique: async () => ({ estimatedSoc: soc }) }, aIPrediction: { findFirst: async () => prediction } };
  const { default: router } = await loadModule("src/routes/routeRoutes.js", { prisma, firebaseAuth: { verifyIdToken: async () => ({ uid: "firebase-owner" }) }, env: { GOOGLE_ROUTES_API_KEY: "fixture-key", ...env }, fetch: async () => ({ ok: true, status: 200, json: async () => ({ routes: googleRoutes }) }) });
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

test("without a valid SoH, routing assumes a worn battery (0.80) and says so", async () => {
  for (const prediction of [null, { soh: 0.5, outOfTrainingRange: ["voltage_mean_v"] }]) {
    const data = await route({ soc: 22, prediction });
    assert.equal(data.battery.soh, 0.8);
    assert.equal(data.battery.sohSource, "assumed-default");
    assert.match(data.battery.sohWarning, /80%/);
    assert.equal(data.realBatteryValues.soh, null);
    assert.equal(data.realBatteryValues.sohPercent, null);
    // Same choice as a measured SoH of 0.80, not the healthy-battery choice (Route 2).
    assert.equal(data.recommendedRouteIndex, 0);
  }
});

test("a valid SoH is used as measured, without a warning", async () => {
  for (const prediction of [{ soh: 0.5, outOfTrainingRange: [] }, { soh: 0.5 }]) {
    const data = await route({ soc: 22, prediction });
    assert.equal(data.battery.soh, 0.5);
    assert.equal(data.battery.sohSource, "prediction");
    assert.equal(data.battery.sohWarning, null);
    assert.equal(data.realBatteryValues.soh, 0.5);
  }
});

test("the assumed SoH is configurable and an invalid setting keeps 0.80", async () => {
  assert.equal((await route({ soc: 90, prediction: null, env: { ROUTE_DEFAULT_SOH: "0.7" } })).battery.soh, 0.7);
  for (const bad of ["0", "1.5", "abc", ""]) assert.equal((await route({ soc: 90, prediction: null, env: { ROUTE_DEFAULT_SOH: bad } })).battery.soh, 0.8);
});

test("a test SoH replaces the assumed one, so no warning is shown", async () => {
  const env = { GREENMILE_VALIDATION_ENABLED: "true" };
  const data = await route({ soc: 90, prediction: null, env, role: "ADMIN", body: { testBattery: { soh: 0.9 } } });
  assert.equal(data.battery.soh, 0.9);
  assert.equal(data.battery.sohSource, "validation-test");
  assert.equal(data.battery.sohWarning, null);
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
