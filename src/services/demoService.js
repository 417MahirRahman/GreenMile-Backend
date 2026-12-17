import { prisma } from "../lib/prisma.js";
import { processBatteryReading } from "./batteryProcessingService.js";
import { runAutomaticSoHPrediction } from "./sohPredictionService.js";
import { ApiError } from "../utils/validation.js";

export const DEMO_BATTERY_PREFIX = "greenmile-demo:";
const simulations = new Set();

// Demo discharge profile inside the Ridge model's training range (report Section 4.13):
// about 2 A constant-current discharge with NASA-like voltage and temperature.
// "age" is the number of earlier demo cycles; it lowers voltage and raises temperature
// slightly so the demo SoH falls gradually (about 0.99 to 0.84). Capped so every
// feature stays inside the training range.
const DEMO_VOLTAGE_CURVE = [4.15, 3.82, 3.68, 3.6, 3.53, 3.46, 3.34, 2.69];
const DEMO_CURRENT_A = -1.98;
const DEMO_MAX_AGE = 55;
export function demoSample(sample, age) {
  const a = Math.min(Math.max(age, 0), DEMO_MAX_AGE);
  if (sample >= DEMO_VOLTAGE_CURVE.length) return { voltageValue: 3.45, currentValue: 0, temperatureValue: 37 + 0.015 * a };
  const fade = 0.0012 * a * (sample / 7 + 0.5) + (sample === 7 ? 0.008 * a : 0);
  return { voltageValue: Number((DEMO_VOLTAGE_CURVE[sample] - fade).toFixed(4)), currentValue: DEMO_CURRENT_A, temperatureValue: Number((29.6 + sample * 1.1 + 0.015 * a).toFixed(3)) };
}

export function assertDemoAccess(user) {
  if (!user || !["GUEST", "DEMO", "ADMIN"].includes(user.role)) throw new ApiError(403, "Simulation is restricted to guest, demo, or administrator accounts.");
}

export async function ensureDemoVehicle(user) {
  assertDemoAccess(user);
  const batteryId = `${DEMO_BATTERY_PREFIX}${user.id}`;
  let vehicle = await prisma.vehicle.findUnique({ where: { batteryId } });
  if (!vehicle) {
    try { vehicle = await prisma.vehicle.create({ data: { userId: user.id, vehicleName: "GreenMile Demo Vehicle", batteryId, batteryCapacityKWh: 15 } }); }
    catch (error) {
      if (error.code !== "P2002") throw error;
      vehicle = await prisma.vehicle.findUnique({ where: { batteryId } });
    }
  }
  if (!vehicle || vehicle.userId !== user.id) throw new ApiError(409, "Demo vehicle identity conflict.");
  return vehicle;
}

export async function simulateCycles(user, cycles = 1) {
  assertDemoAccess(user);
  if (!Number.isInteger(cycles) || cycles < 1 || cycles > 10) throw new ApiError(400, "cycles must be an integer from 1 to 10.");
  const batteryId = `${DEMO_BATTERY_PREFIX}${user.id}`;
  if (simulations.has(batteryId)) throw new ApiError(409, "A simulation is already running for this demo battery.");
  simulations.add(batteryId);
  try {
    const vehicle = await ensureDemoVehicle(user);
    const state = await prisma.batteryState.findUnique({ where: { batteryId } });
    const end = Date.now();
    const start = end - cycles * 270000;
    // Backfill isolated demo readings, never write future timestamps or move
    // existing battery time backwards. Subsequent batches require elapsed time.
    if (state?.lastTimestamp && new Date(state.lastTimestamp).getTime() >= start) throw new ApiError(409, "Not enough elapsed time for another chronological demo batch. Wait before simulating again.");
    const results = [];
    const priorCycles = Number(state?.completedDischargeCycles) || 0;
    for (let cycle = 0; cycle < cycles; cycle++) {
      let result;
      for (let sample = 0; sample <= 8; sample++) {
        const now = new Date(start + cycle * 270000 + sample * 30000);
        result = await processBatteryReading({ batteryId, ...demoSample(sample, priorCycles + cycle), ratedCapacityMah: 2000, initialSoc: 90 }, { now, simulated: true });
      }
      const automaticSoH = result.aiCycle.completedCycle ? await runAutomaticSoHPrediction(batteryId) : { triggered: false, readyForPrediction: false };
      results.push({ cycleFeature: result.aiCycle.completedCycle, automaticSoH });
    }
    return { simulation: true, telemetryModel: "nasa-like-2A-discharge", vehicle, readingsGenerated: cycles * 9, cyclesCompleted: results.filter((result) => result.cycleFeature).length, results };
  } finally { simulations.delete(batteryId); }
}
