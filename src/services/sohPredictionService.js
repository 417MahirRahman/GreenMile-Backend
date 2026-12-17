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

export async function predictFromCycleFeatures(batteryId) {
  const latestCycle = await prisma.batteryCycleFeature.findFirst({ where: { batteryId }, orderBy: { cycleNumber: "desc" } });
  if (!latestCycle) return { readyForPrediction: false, availableCycles: 0, requiredCycles: REQUIRED_CYCLES, remainingCycles: REQUIRED_CYCLES };
  const features = toModelFeatures(latestCycle);
  validateAIFeatures(features);
  const prediction = await predictSoH({ batteryId, features });
  const sohValue = validateSoH(prediction, batteryId);
  const outOfTrainingRange = prediction.outOfTrainingRange || [];
  const savedPrediction = await prisma.aIPrediction.create({ data: { batteryId, soh: sohValue, futureDegradation: null, outOfTrainingRange, modelVersion: prediction.modelVersion ?? null, predictionTime: new Date() } });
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
