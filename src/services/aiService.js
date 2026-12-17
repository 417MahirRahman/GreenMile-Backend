import { requestJSON } from "../utils/upstream.js";
const AI_SERVICE_URL = process.env.AI_SERVICE_URL || "http://127.0.0.1:8000";

// ======================================================
// GREENMILE SOH SERVICE (FastAPI, ai-service/)
// ======================================================
//
// The Ridge SoH model (report Section 3.12) runs in the separate FastAPI
// service. Node sends the five physical features of the latest completed
// discharge cycle and receives SoH plus any features outside the training range.
// ======================================================

const checkAIHealth = async () => {
  const { response, data } = await requestJSON(`${AI_SERVICE_URL}/health`);

  if (!response.ok) {
    throw new Error(`FastAPI health check failed with status ${response.status}`);
  }

  return data;
};

const predictSoH = async ({ batteryId, features }) => {
  const { response, data } = await requestJSON(`${AI_SERVICE_URL}/predict/soh`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      batteryId,
      features,
    }),
  });

  if (!response.ok) {
    throw new Error(
      data?.detail
        ? JSON.stringify(data.detail)
        : `FastAPI prediction failed with status ${response.status}`,
    );
  }

  return data;
};

export { checkAIHealth, predictSoH };
