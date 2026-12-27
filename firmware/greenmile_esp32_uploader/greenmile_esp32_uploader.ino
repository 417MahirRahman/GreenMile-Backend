// GreenMile ESP32 reading uploader
// ESP32-WROOM-32 + INA219 (I2C: SDA 21, SCL 22) + DS18B20 (GPIO 4, 4.7k pull-up)
//
// Sends one reading every SEND_INTERVAL_MS to POST /api/battery/readings.
// Why earlier uploads failed, and what this sketch does about each:
//   1. Vercel only serves HTTPS. A plain http:// POST gets a 308 redirect that
//      HTTPClient does not follow for POST, so nothing is saved.
//      -> uses WiFiClientSecure and an https:// URL.
//   2. The backend needs Content-Type: application/json, or req.body is empty (400).
//   3. batteryId must belong to a vehicle already created in the app (404 otherwise).
//   4. Sign convention: positive current = charging, negative = discharging.
//      INA219 reports positive current from VIN+ to VIN-. With the wiring of this project
//      (Battery+ -> VIN+ -> VIN- -> load) a discharge reads positive, so CURRENT_SIGN is -1.
//      Set it to 1 only if VIN+ and VIN- are swapped.
//   5. Readings more than 300 s apart start a new session, so keep the interval short.
//
// Libraries: Adafruit INA219, OneWire, DallasTemperature (all in the Arduino Library Manager).

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <Wire.h>
#include <Adafruit_INA219.h>
#include <OneWire.h>
#include <DallasTemperature.h>

// ---------- Edit these ----------
const char* WIFI_SSID     = "YOUR_WIFI_NAME";
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";
const char* API_BASE      = "https://YOUR-BACKEND.vercel.app";  // no trailing slash
const char* BATTERY_ID    = "YOUR_BATTERY_ID";                   // same as the vehicle's batteryId in the app
const char* DEVICE_KEY    = "";                                  // value of DEVICE_API_KEY on the server, or "" if unset
const float RATED_CAPACITY_MAH = 1000.0;                         // cautious value until the cell is measured; used only on the first reading
const float INITIAL_SOC        = 100.0;                          // used only on the first reading
const int   CURRENT_SIGN       = -1;                             // -1 for Battery+ -> VIN+ -> VIN- -> load
const unsigned long SEND_INTERVAL_MS = 30000;                    // must stay well under 300 s
// ---------------------------------

#define SDA_PIN 21
#define SCL_PIN 22
#define ONE_WIRE_BUS 4

Adafruit_INA219 ina219;
OneWire oneWire(ONE_WIRE_BUS);
DallasTemperature sensors(&oneWire);
unsigned long lastSend = 0;

void connectWiFi() {
  if (WiFi.status() == WL_CONNECTED) return;
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print("Wi-Fi connecting");
  for (int i = 0; i < 40 && WiFi.status() != WL_CONNECTED; i++) { delay(500); Serial.print("."); }
  Serial.println(WiFi.status() == WL_CONNECTED ? " connected, IP " + WiFi.localIP().toString() : " FAILED");
}

int request(const char* method, const String& path, const String& body, String& response) {
  WiFiClientSecure client;
  client.setInsecure();  // prototype: skips certificate check. For production, use client.setCACert(rootCA).
  HTTPClient http;
  http.setTimeout(15000);
  if (!http.begin(client, String(API_BASE) + path)) return -1;
  http.addHeader("Content-Type", "application/json");
  if (strlen(DEVICE_KEY) > 0) http.addHeader("X-Device-Key", DEVICE_KEY);
  int code = (strcmp(method, "GET") == 0) ? http.GET() : http.POST(body);
  response = code > 0 ? http.getString() : http.errorToString(code);
  http.end();
  return code;
}

void setup() {
  Serial.begin(115200);
  Wire.begin(SDA_PIN, SCL_PIN);
  if (!ina219.begin()) { Serial.println("INA219: NOT FOUND"); while (1) delay(1000); }
  sensors.begin();
  Serial.printf("DS18B20 devices found: %d\n", sensors.getDeviceCount());

  connectWiFi();
  String response;
  int code = request("GET", "/api/battery/device-ping", "", response);
  Serial.printf("Ping %d: %s\n", code, response.c_str());  // 200 = Wi-Fi, TLS and device key all OK
}

void loop() {
  if (millis() - lastSend < SEND_INTERVAL_MS && lastSend != 0) return;
  lastSend = millis();
  connectWiFi();
  if (WiFi.status() != WL_CONNECTED) return;

  float busV = ina219.getBusVoltage_V();
  float shuntMv = ina219.getShuntVoltage_mV();
  float voltage = busV + shuntMv / 1000.0;
  float currentA = CURRENT_SIGN * ina219.getCurrent_mA() / 1000.0;
  sensors.requestTemperatures();
  float tempC = sensors.getTempCByIndex(0);
  if (tempC == DEVICE_DISCONNECTED_C) { Serial.println("DS18B20 read failed, skipping"); return; }

  char body[256];
  snprintf(body, sizeof(body),
           "{\"batteryId\":\"%s\",\"voltage\":%.4f,\"current\":%.4f,\"temperature\":%.2f,\"ratedCapacityMah\":%.1f,\"initialSoc\":%.1f}",
           BATTERY_ID, voltage, currentA, tempC, RATED_CAPACITY_MAH, INITIAL_SOC);

  String response;
  int code = request("POST", "/api/battery/readings", body, response);
  Serial.printf("V=%.3f I=%.3f T=%.2f -> HTTP %d\n", voltage, currentA, tempC, code);
  if (code != 201) Serial.println(response);
}
