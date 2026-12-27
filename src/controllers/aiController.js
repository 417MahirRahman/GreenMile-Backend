import { prisma } from "../lib/prisma.js";

import { predictFromCycleFeatures, findLatestValidPrediction, isValidPrediction, REQUIRED_CYCLES } from "../services/sohPredictionService.js";
import { validateAIFeatures, validateSoH, sendError } from "../utils/validation.js";
import { checkAIHealth, predictSoH } from "../services/aiService.js";

// ======================================================
// CHECK FASTAPI SOH SERVICE
// ======================================================

const getAIHealth = async (req, res) => {
  try {
    const data = await checkAIHealth();

    res.json({
      success: true,
      message: "FastAPI SoH service is connected",
      data,
    });
  } catch (error) {
    console.error("FastAPI health check error:", error.code || error.name || "Error");

    return sendError(res, error, "Unable to connect to FastAPI SoH service", 503);
  }
};

// ======================================================
// MANUAL SOH PREDICTION (research only, not stored)
// ======================================================

const predictBatterySoH = async (req, res) => {
  try {
    const { batteryId, features } = req.body;

    if (!batteryId) {
      return res.status(400).json({
        success: false,
        message: "batteryId is required",
      });
    }

    validateAIFeatures(features);
    const prediction = await predictSoH({ batteryId, features });

    validateSoH(prediction, batteryId);
    res.json({
      success: true,
      message: "SoH prediction received successfully",
      data: prediction,
    });
  } catch (error) {
    console.error("SoH prediction error:", error.code || error.name || "Error");

    return sendError(res, error, "Failed to predict battery SoH");
  }
};

// ======================================================
// AUTOMATIC SOH PREDICTION FROM DATABASE
// ======================================================

const predictSoHFromDatabase = async (req, res) => {
  try {
    const { batteryId } = req.body;

    if (!batteryId) {
      return res.status(400).json({
        success: false,
        message: "batteryId is required",
      });
    }

    const vehicle = await prisma.vehicle.findUnique({
      where: {
        batteryId,
      },
    });

    if (!vehicle) {
      return res.status(404).json({
        success: false,
        message: `No vehicle found for batteryId ${batteryId}`,
      });
    }

    const result = await predictFromCycleFeatures(batteryId);
    if (!result.readyForPrediction) return res.status(200).json({ success: false, readyForPrediction: false, message: "No completed discharge cycle yet. SoH becomes available after the first completed discharge cycle.", data: { batteryId, availableCycles: result.availableCycles, requiredCycles: REQUIRED_CYCLES, remainingCycles: result.remainingCycles } });
    const { cycleUsed, features, prediction, savedPrediction } = result;

    return res.json({
      success: true,
      readyForPrediction: true,
      message: prediction.valid
        ? "SoH predicted and saved successfully"
        : "SoH saved, but some inputs are outside the model's training range, so it is not used as a valid SoH",
      data: {
        batteryId,
        cycleUsed,
        featuresSentToModel: features,
        prediction,
        savedPrediction,
      },
    });
  } catch (error) {
    console.error("Automatic SoH prediction error:", error.code || error.name || "Error");

    return sendError(res, error, "Failed to automatically predict SoH");
  }
};

// ======================================================
// GET LATEST SAVED SOH PREDICTION
// ======================================================

const getLatestSoHPrediction = async (req, res) => {
  try {
    const { batteryId } = req.query;

    if (!batteryId) {
      return res.status(400).json({
        success: false,
        message: "batteryId is required",
      });
    }

    // The last valid estimate stays on the dashboard. A flagged one is returned only when
    // the battery has no valid estimate yet, and then without a display value.
    const prediction = await findLatestValidPrediction(batteryId) ?? await prisma.aIPrediction.findFirst({
      where: {
        batteryId,
      },
      orderBy: {
        predictionTime: "desc",
      },
    });

    if (!prediction) {
      return res.status(404).json({
        success: false,
        message: "No SoH prediction found for this battery",
      });
    }

    const valid = isValidPrediction(prediction);

    return res.json({
      success: true,
      data: {
        ...prediction,
        outOfTrainingRange: prediction.outOfTrainingRange || [],
        valid,
        sohPercent: Number(prediction.soh) * 100,
        // Out-of-range estimates are not shown as a valid SoH (report Section 3.12).
        displaySoHPercent: valid ? Number(prediction.soh) * 100 : null,
      },
    });
  } catch (error) {
    console.error("Error getting latest SoH:", error.code || error.name || "Error");

    return sendError(res, error, "Failed to get latest SoH prediction");
  }
};

export {
  getAIHealth,
  predictBatterySoH,
  predictSoHFromDatabase,
  getLatestSoHPrediction,
};
