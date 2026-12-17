import test from "node:test";
import assert from "node:assert/strict";
import { loadModule, dispatch } from "./helpers/runtime.js";
import { googleRoutes, routeBody } from "./helpers/scenarios.js";

async function route({ soc, prediction }) {
  const prisma = { user: { findUnique: async () => ({ id: "owner", role: "USER" }) }, vehicle: { findUnique: async () => ({ userId: "owner", batteryId: routeBody.batteryId, batteryCapacityKWh: 15 }) }, batteryState: { findUnique: async () => ({ estimatedSoc: soc }) }, aIPrediction: { findFirst: async () => prediction } };
  const { default: router } = await loadModule("src/routes/routeRoutes.js", { prisma, firebaseAuth: { verifyIdToken: async () => ({ uid: "firebase-owner" }) }, env: { GOOGLE_ROUTES_API_KEY: "fixture-key" }, fetch: async () => ({ ok: true, status: 200, json: async () => ({ routes: googleRoutes }) }) });
  const result = await dispatch(router, "post", "/", { headers: { authorization: "Bearer fixture-token" }, body: { ...routeBody } });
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

test("latest SoH flagged out of training range falls back to SoH 1.0 for routing", async () => {
  const flagged = await route({ soc: 22, prediction: { soh: 0.5, outOfTrainingRange: ["voltage_mean_v"] } });
  assert.equal(flagged.battery.soh, 1);
  assert.equal(flagged.realBatteryValues.soh, 1);
  const valid = await route({ soc: 22, prediction: { soh: 0.5, outOfTrainingRange: [] } });
  assert.equal(valid.battery.soh, 0.5);
  const legacy = await route({ soc: 22, prediction: { soh: 0.5 } });
  assert.equal(legacy.battery.soh, 0.5);
});
