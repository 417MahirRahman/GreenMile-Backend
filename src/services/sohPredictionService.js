import { prisma } from "../lib/prisma.js";
import { predictSoH } from "./aiService.js";
import { validateAIFeatures, validateSoH } from "../utils/validation.js";

// The Ridge model needs one completed discharge cycle (report Section 3.12).
export const REQUIRED_CYCLES = 1;

export const toModelFeatures = (cycle) => ({
  voltage_mean_v: Number(cycle.voltageMeanV),
  voltage_min_v: Number(cycle.voltageMinV),
  current_abs_mean_a: Number(cycle.currentAbsMeanA),
  temperature_mean_c: Number(cycle.temperatureMeanC),
  temperature_max_c: Number(cycle.temperatureMaxC),
});

// Validated Ridge prediction for one stored cycle, ready to save (predictionTime is added by the caller).
export async function requestCyclePrediction(batteryId, cycle, timeoutMs) {
  const features = toModelFeatures(cycle);
  validateAIFeatures(features);
  const prediction = await predictSoH({ batteryId, features }, timeoutMs);
  const soh = validateSoH(prediction, batteryId);
  return { features, prediction, data: { batteryId, soh, futureDegradation: null, outOfTrainingRange: prediction.outOfTrainingRange || [], modelVersion: prediction.modelVersion ?? null } };
}

export async function predictFromCycleFeatures(batteryId) {
  const latestCycle = await prisma.batteryCycleFeature.findFirst({ where: { batteryId }, orderBy: { cycleNumber: "desc" } });
  if (!latestCycle) return { readyForPrediction: false, availableCycles: 0, requiredCycles: REQUIRED_CYCLES, remainingCycles: REQUIRED_CYCLES };
  const { features, prediction, data } = await requestCyclePrediction(batteryId, latestCycle);
  const savedPrediction = await prisma.aIPrediction.create({ data: { ...data, predictionTime: new Date() } });
  return { readyForPrediction: true, cycleUsed: latestCycle.cycleNumber, features, prediction, savedPrediction };
}

export async function runAutomaticSoHPrediction(batteryId) {
  try {
    const result = await predictFromCycleFeatures(batteryId);
    if (!result.readyForPrediction) return { triggered: false, ...result, message: `Need ${result.remainingCycles} more completed cycle(s) for SoH prediction` };
    return { triggered: true, readyForPrediction: true, cycleUsed: result.cycleUsed, prediction: result.prediction, savedPrediction: result.savedPrediction };
  } catch {
    // Reading/state transaction already committed. Do not suggest retrying ingestion.
    return { triggered: false, readyForPrediction: false, error: "SoH prediction unavailable; battery reading remains saved." };
  }
}

// A prediction is a valid SoH only if no input was outside the training range.
export const isValidPrediction = (prediction) => Boolean(prediction) && (!Array.isArray(prediction.outOfTrainingRange) || prediction.outOfTrainingRange.length === 0);

// The newest valid SoH of a battery. A short discharge can add a flagged estimate, which must
// not hide the last valid one. Null when the battery has no valid estimate yet.
export const findLatestValidPrediction = (batteryId, db = prisma) => db.aIPrediction.findFirst({
  where: { batteryId, outOfTrainingRange: { isEmpty: true } },
  orderBy: { predictionTime: "desc" },
});
