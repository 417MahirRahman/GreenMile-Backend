import test from "node:test";
import assert from "node:assert/strict";
import { loadModule, memoryDatabase } from "./helpers/runtime.js";

const batteryId = "cell";

// Discharges a 2000 mAh cell at 2 A in one-minute steps and returns the last result.
async function discharge({ prediction, minutes, initialSoc = 100, current = -2 }) {
  const clock = { now: Date.parse("2026-01-01T00:00:00Z") };
  const start = clock.now;
  const { prisma, store } = memoryDatabase(clock);
  if (prediction) store.predictions.push({ batteryId, predictionTime: new Date(start - 1000), outOfTrainingRange: [], ...prediction });
  const { processBatteryReading } = await loadModule("src/services/batteryProcessingService.js", { prisma, clock });
  let result;
  for (let minute = 0; minute <= minutes; minute++) {
    clock.now = start + minute * 60000;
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

test("without a valid SoH the rated capacity is used and reported", async () => {
  for (const prediction of [null, { soh: 0.5, outOfTrainingRange: ["voltage_mean_v"] }]) {
    const result = await discharge({ prediction, minutes: 30 });
    near(result.batteryState.estimatedSoc, 50);
    assert.equal(result.socCalculation.capacityBasis, "rated");
  }
});

test("equivalent full cycles still use the rated capacity", async () => {
  near((await discharge({ prediction: { soh: 0.7 }, minutes: 30 })).cycleInformation.equivalentFullCycles, 0.5);
});
