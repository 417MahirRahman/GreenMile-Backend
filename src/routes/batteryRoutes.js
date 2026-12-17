import { requireAuth } from "../middleware/authMiddleware.js";
import { requireBatteryOwnership } from "../middleware/batteryOwnershipMiddleware.js";
import { requireResearchPermission } from "../middleware/validationMiddleware.js";
import { requireDeviceKey } from "../middleware/deviceAuthMiddleware.js";
import express from "express";

import {
  createBatteryReading,
  getLatestBatteryReading,
  getTotalEnergyConsumption,
} from "../controllers/batteryController.js";

import {
  aggregateCycleFeatures,
  getLatestCycleFeatures,
} from "../controllers/cycleFeatureController.js";

const router = express.Router();

// ESP32 device path. Protected by X-Device-Key when DEVICE_API_KEY is set.
// Lets the device check Wi-Fi, TLS and its key before sending readings.
router.get("/device-ping", requireDeviceKey, (req, res) => res.json({ success: true, message: "GreenMile backend reachable", serverTime: new Date().toISOString() }));

// Save battery reading
router.post("/readings", requireDeviceKey, createBatteryReading);

// Get latest battery reading
router.get("/latest", requireAuth, requireBatteryOwnership(), getLatestBatteryReading);

// Get total accumulated energy
router.get("/energy-total", requireAuth, requireBatteryOwnership(), getTotalEnergyConsumption);

router.post("/cycle-features/aggregate", requireAuth, requireBatteryOwnership("body"), requireResearchPermission, aggregateCycleFeatures);

router.get("/cycle-features", requireAuth, requireBatteryOwnership(), getLatestCycleFeatures);

export default router;
