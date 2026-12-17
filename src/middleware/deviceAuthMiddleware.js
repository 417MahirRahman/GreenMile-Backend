// ======================================================
// ESP32 DEVICE KEY (optional)
// ======================================================
//
// POST /api/battery/readings is called by the ESP32, which has no Firebase
// login. When DEVICE_API_KEY is set on the server, the device must send the
// same value in the "X-Device-Key" header. When it is not set, the endpoint
// stays open as before (prototype behaviour), so existing callers keep working.
// ======================================================

const sameString = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

export function requireDeviceKey(req, res, next) {
  const expected = process.env.DEVICE_API_KEY;
  if (!expected) return next();
  const supplied = req.headers?.["x-device-key"];
  if (!sameString(supplied, expected)) return res.status(401).json({ success: false, message: "A valid X-Device-Key header is required." });
  return next();
}
