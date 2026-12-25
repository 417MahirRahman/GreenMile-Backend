import { prisma } from "../lib/prisma.js";
import { processBatteryReading } from "./batteryProcessingService.js";
import { isValidPrediction, requestCyclePrediction } from "./sohPredictionService.js";
import { checkAIHealth } from "./aiService.js";
import { ApiError } from "../utils/validation.js";

export const DEMO_BATTERY_PREFIX = "greenmile-demo:";
const simulations = new Set();

// Demo discharge profile inside the Ridge model's training range (report Section 4.13):
// about 2 A constant-current discharge with NASA-like voltage and temperature.
// "age" is the number of earlier demo cycles; it lowers voltage and raises temperature
// slightly so the demo SoH falls gradually (about 0.99 to 0.89). Capped so every
// feature stays inside the training range.
const DEMO_VOLTAGE_CURVE = [4.11, 3.82, 3.68, 3.6, 3.53, 3.46, 3.34, 2.69];
const DEMO_CURRENT_A = -1.98;
const DEMO_MAX_AGE = 45;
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

// Hosted SoH service may be asleep; give it time to boot once, then predict in parallel.
const SOH_WAKE_TIMEOUT_MS = 75000;
const SOH_PREDICT_TIMEOUT_MS = 30000;
const SAMPLE_SECONDS = 30;
const CYCLE_SECONDS = 270;

const isDate = (value) => Object.prototype.toString.call(value) === "[object Date]";
const copy = (value) => (value ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, isDate(item) ? new Date(item.getTime()) : Array.isArray(item) ? [...item] : item])) : value);
const newId = () => globalThis.crypto?.randomUUID?.() ?? `demo-${Date.now()}-${Math.random().toString(16).slice(2)}`;
const STATE_FIELDS = ["estimatedSoc", "usedCapacityMah", "totalDischargedCapacityMah", "ratedCapacityMah", "lastCurrent", "lastTimestamp", "activeDischargeStartedAt", "completedDischargeCycles"];

// In-memory stand-in for the Prisma calls processBatteryReading makes, so a whole demo
// batch runs through the normal pipeline without one database round trip per reading.
// Everything it records is written afterwards in a single transaction.
function demoBatch({ state, latestCycleNumber, latestPrediction, sessionReadings }) {
  let current = copy(state);
  let prediction = latestPrediction;
  const readings = [];
  const cycles = [];
  const known = [...sessionReadings];
  const inRange = (row, where) => Object.entries(where).every(([key, value]) => {
    const plain = (v) => (isDate(v) ? v.getTime() : v);
    if (isDate(value) || typeof value !== "object" || value === null) return plain(row[key]) === plain(value);
    const field = plain(row[key]);
    const bound = plain;
    return (!("gte" in value) || field >= bound(value.gte)) && (!("lt" in value) || field < bound(value.lt));
  });
  const db = {
    batteryState: {
      findUnique: async () => copy(current),
      create: async ({ data }) => { current = { id: newId(), ...copy(data) }; return copy(current); },
      update: async ({ data }) => { current = { ...current, ...copy(data) }; return copy(current); },
    },
    batteryReading: {
      create: async ({ data }) => { const row = { id: newId(), ...copy(data) }; readings.push(row); known.push(row); return copy(row); },
      findMany: async ({ where }) => known.filter((row) => inRange(row, where)).sort((a, b) => a.timestamp - b.timestamp).map(copy),
    },
    // The latest saved SoH, or this batch's first one when nothing valid was saved before.
    aIPrediction: { findFirst: async () => prediction },
    batteryCycleFeature: {
      findFirst: async () => {
        const last = cycles.at(-1)?.cycleNumber ?? latestCycleNumber;
        return last === null || last === undefined ? null : { cycleNumber: last };
      },
      create: async ({ data }) => { const row = { id: newId(), ...copy(data) }; cycles.push(row); return copy(row); },
    },
  };
  return { db, readings, cycles, state: () => copy(current), usePrediction: (value) => { prediction = value; } };
}

async function saveBatch(batteryId, previous, batch) {
  const next = batch.state();
  const fields = Object.fromEntries(STATE_FIELDS.map((key) => [key, next[key]]));
  await prisma.$transaction(async (tx) => {
    if (previous) {
      // Optimistic check: another writer must not have moved this battery's clock meanwhile.
      const { count } = await tx.batteryState.updateMany({ where: { batteryId, lastTimestamp: previous.lastTimestamp }, data: fields });
      if (count !== 1) throw new ApiError(409, "The demo battery changed during simulation. Try again.");
    } else {
      await tx.batteryState.create({ data: { batteryId, ...fields } });
    }
    if (batch.readings.length) await tx.batteryReading.createMany({ data: batch.readings });
    if (batch.cycles.length) await tx.batteryCycleFeature.createMany({ data: batch.cycles });
  });
}

export async function simulateCycles(user, cycles = 1) {
  assertDemoAccess(user);
  if (!Number.isInteger(cycles) || cycles < 1 || cycles > 10) throw new ApiError(400, "cycles must be an integer from 1 to 10.");
  const batteryId = `${DEMO_BATTERY_PREFIX}${user.id}`;
  if (simulations.has(batteryId)) throw new ApiError(409, "A simulation is already running for this demo battery.");
  simulations.add(batteryId);
  try {
    // Start waking the SoH service now so it boots while the readings are prepared and saved.
    const sohReady = checkAIHealth(SOH_WAKE_TIMEOUT_MS).then(() => true, () => false);
    const [vehicle, state, latestCycle, latestPrediction] = await Promise.all([
      ensureDemoVehicle(user),
      prisma.batteryState.findUnique({ where: { batteryId } }),
      prisma.batteryCycleFeature.findFirst({ where: { batteryId }, orderBy: { cycleNumber: "desc" }, select: { cycleNumber: true } }),
      prisma.aIPrediction.findFirst({ where: { batteryId }, orderBy: { predictionTime: "desc" } }),
    ]);
    const end = Date.now();
    const start = end - cycles * CYCLE_SECONDS * 1000;
    // Backfill isolated demo readings, never write future timestamps or move
    // existing battery time backwards. Subsequent batches require elapsed time.
    if (state?.lastTimestamp && new Date(state.lastTimestamp).getTime() >= start) throw new ApiError(409, "Not enough elapsed time for another chronological demo batch. Wait before simulating again.");
    const sessionReadings = state?.activeDischargeStartedAt
      ? await prisma.batteryReading.findMany({ where: { batteryId, timestamp: { gte: state.activeDischargeStartedAt } }, orderBy: { timestamp: "asc" } })
      : [];
    const batch = demoBatch({ state, latestCycleNumber: latestCycle?.cycleNumber ?? null, latestPrediction, sessionReadings });
    const requestPrediction = (cycle, timeoutMs) => requestCyclePrediction(batteryId, cycle, timeoutMs).then((value) => ({ value }), () => ({ error: true }));
    const completed = [];
    let firstOutcome = null;
    const priorCycles = Number(state?.completedDischargeCycles) || 0;
    for (let cycle = 0; cycle < cycles; cycle++) {
      let result;
      for (let sample = 0; sample <= 8; sample++) {
        const now = new Date(start + (cycle * CYCLE_SECONDS + sample * SAMPLE_SECONDS) * 1000);
        result = await processBatteryReading({ batteryId, ...demoSample(sample, priorCycles + cycle), ratedCapacityMah: 2000, initialSoc: 90 }, { now, simulated: true, db: batch.db });
      }
      completed.push(result.aiCycle.completedCycle);
      // Like a real battery, a new demo battery uses its own SoH once session 1 is complete.
      // If the SoH service does not answer, SoC stays relative to the rated capacity.
      if (cycle === 0 && cycles > 1 && completed[0] && !isValidPrediction(latestPrediction) && await sohReady) {
        firstOutcome = await requestPrediction(completed[0], SOH_PREDICT_TIMEOUT_MS);
        if (firstOutcome.value) batch.usePrediction(firstOutcome.value.data);
      }
    }
    await saveBatch(batteryId, state, batch);

    // Readings are committed. One Ridge prediction per completed cycle; the remaining ones run in parallel.
    const awake = await sohReady;
    const outcomes = await Promise.all(completed.map((cycle, index) => {
      if (!cycle) return null;
      if (index === 0 && firstOutcome?.value) return firstOutcome;
      return requestPrediction(cycle, awake ? SOH_PREDICT_TIMEOUT_MS : SOH_WAKE_TIMEOUT_MS);
    }));
    // Increasing timestamps keep "latest SoH" equal to the newest cycle's prediction.
    const base = Date.now() - outcomes.length;
    const rows = outcomes.map((outcome, index) => outcome?.value ? { id: newId(), ...outcome.value.data, predictionTime: new Date(base + index) } : null);
    const saved = rows.filter(Boolean);
    let saveFailed = false;
    if (saved.length) await prisma.aIPrediction.createMany({ data: saved }).catch(() => { saveFailed = true; });
    const results = completed.map((cycle, index) => {
      const outcome = outcomes[index];
      let automaticSoH;
      if (!cycle) automaticSoH = { triggered: false, readyForPrediction: false };
      else if (!outcome?.value || saveFailed) automaticSoH = { triggered: false, readyForPrediction: false, error: "SoH prediction unavailable; battery reading remains saved." };
      else automaticSoH = { triggered: true, readyForPrediction: true, cycleUsed: cycle.cycleNumber, prediction: outcome.value.prediction, savedPrediction: rows[index] };
      return { cycleFeature: cycle, automaticSoH };
    });
    return { simulation: true, telemetryModel: "nasa-like-2A-discharge", vehicle, readingsGenerated: cycles * 9, cyclesCompleted: results.filter((result) => result.cycleFeature).length, results };
  } finally { simulations.delete(batteryId); }
}
