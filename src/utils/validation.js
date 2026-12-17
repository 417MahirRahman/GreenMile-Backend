export class ApiError extends Error {
  constructor(status, message, details) { super(message); this.status = status; this.details = details; }
}

export const isIdentifier = (value) => typeof value === "string" && value.length > 0 && value.length <= 200 && value.trim() === value && !/[\x00-\x1f]/.test(value);
export const isFiniteValue = (value) => (typeof value === "number" || (typeof value === "string" && value.trim() !== "")) && Number.isFinite(Number(value));
export const isPositiveValue = (value) => isFiniteValue(value) && Number(value) > 0;

// Five physical features of one completed discharge cycle (Ridge SoH model, report Table 3.2).
export const AI_FEATURES = ["voltage_mean_v", "voltage_min_v", "current_abs_mean_a", "temperature_mean_c", "temperature_max_c"];
export function validateAIFeatures(features) {
  if (!features || typeof features !== "object" || Array.isArray(features)) throw new ApiError(400, "features must be an object with the five cycle features");
  const missing = AI_FEATURES.filter((field) => !isFiniteValue(features[field]));
  if (missing.length) throw new ApiError(400, "features must contain the five finite numeric cycle features", { required: AI_FEATURES, invalid: missing });
}
export function validateSoH(prediction, batteryId) {
  if (!prediction || !isFiniteValue(prediction.predictedSoH) || Number(prediction.predictedSoH) < 0 || Number(prediction.predictedSoH) > 1) throw new ApiError(502, "FastAPI returned an invalid fractional SoH value");
  if (prediction.batteryId !== undefined && prediction.batteryId !== batteryId) throw new ApiError(502, "FastAPI returned a different battery identity");
  if (prediction.outOfTrainingRange !== undefined && !Array.isArray(prediction.outOfTrainingRange)) throw new ApiError(502, "FastAPI returned an invalid range flag");
  return Number(prediction.predictedSoH);
}
export function sendError(res, error, fallback, fallbackStatus = 500) {
  return res.status(error.status || fallbackStatus).json({ success: false, message: error.status ? error.message : fallback, ...(error.status && error.details ? { details: error.details } : {}) });
}
