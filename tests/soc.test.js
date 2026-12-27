import test from "node:test";
import assert from "node:assert/strict";
import { loadModule, memoryDatabase } from "./helpers/runtime.js";

const batteryId = "cell";

// Discharges a 2000 mAh cell at 2 A in one-minute steps and returns the last result.
async function discharge({ prediction, minutes, initialSoc = 100, current = -2, onMinute }) {
  const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
  const start = clock.now;
  const { prisma, store } = memoryDatabase(clock);
  if (prediction) store.predictions.push({ batteryId, predictionTime: new Date(start - 1000), outOfTrainingRange: [], ...prediction });
  const { processBatteryReading } = await loadModule("src/services/batteryProcessingService.js", { prisma, clock });
  let result;
  for (let minute = 0; minute <= minutes; minute++) {
    clock.now = start + minute * 60000;
    onMinute?.({ minute, store, now: clock.now });
    result = await processBatteryReading({ batteryId, voltageValue: 3.5, currentValue: current, temperatureValue: 30, ratedCapacityMah: 2000, initialSoc }, { now: new Date(clock.now) });
  }
  return result;
}
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} should be ${expected}`);

test("a cell at 70% SoH reads 0% SoC after giving 70% of its rated charge", async () => {
  const result = await discharge({ prediction: { soh: 0.7 }, minutes: 42 }); // 2 A x 42 min = 1400 mAh
  near(result.batteryState.estimatedSoc, 0);
  near(result.batteryState.usedCapacityMah, 1400);
  near(result.socCalculation.usableCapacityMah, 1400);
  assert.equal(result.socCalculation.capacityBasis, "rated-x-soh");
});

test("charging a worn cell also counts against its usable capacity", async () => {
  near((await discharge({ prediction: { soh: 0.5 }, minutes: 15, initialSoc: 20, current: 2 })).batteryState.estimatedSoc, 70); // 500 of 1000 mAh
});

test("without a valid SoH, SoC is counted against the rated capacity and reported as such", async () => {
  for (const prediction of [null, { soh: 0.5, outOfTrainingRange: ["voltage_mean_v"] }]) {
    const result = await discharge({ prediction, minutes: 30 }); // 1000 of 2000 mAh
    near(result.batteryState.estimatedSoc, 50);
    near(result.batteryState.usedCapacityMah, 1000);
    near(result.socCalculation.usableCapacityMah, 2000);
    assert.equal(result.socCalculation.capacityBasis, "rated");
  }
});

test("the first reading already reports the capacity it is based on", async () => {
  const result = await discharge({ minutes: 0, initialSoc: 90 });
  near(result.batteryState.usedCapacityMah, 200); // 10% of 2000 mAh
  near(result.socCalculation.usableCapacityMah, 2000);
  assert.equal(result.socCalculation.capacityBasis, "rated");
});

test("the first valid SoH changes the rate of discharge but SoC does not jump", async () => {
  const at = async (minutes) => discharge({ minutes, onMinute: ({ minute, store, now }) => {
    if (minute === 31) store.predictions.push({ batteryId, soh: 0.8, outOfTrainingRange: [], predictionTime: new Date(now - 1000) });
  } });
  near((await at(30)).batteryState.estimatedSoc, 50);
  const next = await at(31); // one more minute = 33.3 mAh, now of 1600 mAh
  near(next.batteryState.estimatedSoc, 50 - 100 / 48);
  assert.equal(next.socCalculation.capacityBasis, "rated-x-soh");
});

test("equivalent full cycles still use the rated capacity", async () => {
  near((await discharge({ prediction: { soh: 0.7 }, minutes: 30 })).cycleInformation.equivalentFullCycles, 0.5);
});

test("a flagged SoH after a valid one keeps SoC counted against the last valid SoH", async () => {
  const result = await discharge({ prediction: { soh: 0.8 }, minutes: 24, onMinute: ({ minute, store, now }) => {
    if (minute === 1) store.predictions.push({ batteryId, soh: 0.3, outOfTrainingRange: ["voltage_min_v"], predictionTime: new Date(now - 1000) });
  } });
  near(result.batteryState.estimatedSoc, 50); // 800 of 1600 mAh
  assert.equal(result.socCalculation.capacityBasis, "rated-x-soh");
});
