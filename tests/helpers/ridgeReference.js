// Test-only reference of the FastAPI Ridge SoH service (GreenMile-SoH-API repo, app/model.py).
// Same maths (report Eq. 3.6 and 3.8) and the same response shape, used as the AI mock.
import { RIDGE_MODEL } from "./ridgeSoHModel.js";

const FEATURES = RIDGE_MODEL.features;

export function ridgeSoH(features) {
  let sum = RIDGE_MODEL.intercept;
  FEATURES.forEach((name, j) => { sum += RIDGE_MODEL.coef[j] * ((Number(features[name]) - RIDGE_MODEL.scaler_mean[j]) / RIDGE_MODEL.scaler_scale[j]); });
  return Math.min(Math.max(sum, 0), 1);
}

export function outOfTrainingRange(features) {
  const outside = ([name, [low, high]]) => { const value = Number(features[name]); return !(value >= low && value <= high); };
  return [...FEATURES.map((name) => [name, RIDGE_MODEL.training_feature_range[name]]), ...Object.entries(RIDGE_MODEL.input_check_range)].filter(outside).map(([name]) => name);
}

export const ridgeAI = {
  checkAIHealth: async () => ({ status: "ok", model_name: RIDGE_MODEL.model_name, model_version: RIDGE_MODEL.version }),
  predictSoH: async ({ batteryId, features }) => {
    const predictedSoH = ridgeSoH(features);
    const flagged = outOfTrainingRange(features);
    return { batteryId, predictedSoH, predictedSoHPercent: predictedSoH * 100, outOfTrainingRange: flagged, valid: flagged.length === 0, modelName: RIDGE_MODEL.model_name, modelVersion: RIDGE_MODEL.version };
  },
};
