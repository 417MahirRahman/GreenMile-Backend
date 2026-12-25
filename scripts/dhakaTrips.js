// Test on 30 real Dhaka trips (report Section 5.6): GreenMile, the fastest route, the
// lowest-energy route and GreenMile without the stress score, on the same Google routes.
// The trips, battery cases, options and measures below were committed before the first run.
//
// Usage: node scripts/dhakaTrips.js evening sunday      (live traffic now, then predicted Sunday 09:00)
//        node scripts/dhakaTrips.js night               (live traffic at night)
//        node scripts/dhakaTrips.js summary             (prints the totals of the saved runs)
// It asks for the Google Routes key, or reads GOOGLE_ROUTES_API_KEY. The key is never saved.
// One run is 30 requests; a request that fails on the network is tried once more. A stopped run continues where it ended.
//
// Google does not allow its route data to be stored. Routes are compared in memory and only our own
// results are saved: chosen options, percentage differences and scores. No distance, duration,
// polyline or traffic interval is written to disk.
import fs from "node:fs";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { getGoogleRoutes } from "../src/services/googleRoutesService.js";
import { optimizeRoutes } from "../src/services/routeOptimizationService.js";

// ---------------------------------------------------------------- fixed before the first run
// Public landmarks with approximate coordinates; Google starts at the nearest road.
const P = {
  "Abdullahpur": [23.88, 90.4011], "Uttara House Building": [23.8738, 90.4004], "Airport Station": [23.8519, 90.4081],
  "Khilkhet": [23.8311, 90.4243], "Kuril Bishwa Road": [23.8205, 90.421], "Jamuna Future Park": [23.8111, 90.4247],
  "Pallabi": [23.8256, 90.3642], "Mirpur 10": [23.807, 90.3687], "Mirpur 1": [23.7956, 90.3537], "Gabtoli": [23.7837, 90.3443],
  "Shyamoli": [23.7749, 90.3654], "Agargaon": [23.7778, 90.38], "Mohammadpur Bus Stand": [23.7575, 90.3617],
  "Dhanmondi 27": [23.7556, 90.3747], "Science Lab": [23.7388, 90.3834], "New Market": [23.7332, 90.3842],
  "Azimpur": [23.7278, 90.385], "Lalbagh Fort": [23.719, 90.3881], "Farmgate": [23.7577, 90.3899], "Karwan Bazar": [23.751, 90.3934],
  "Shahbag": [23.7381, 90.3957], "Mohakhali Bus Terminal": [23.773, 90.4014], "Banani Kakoli": [23.7946, 90.4009],
  "Gulshan 1": [23.7806, 90.4167], "Gulshan 2": [23.7947, 90.4143], "Badda Link Road": [23.7806, 90.4261], "Rampura Bridge": [23.768, 90.4231],
  "Malibagh": [23.7497, 90.413], "Khilgaon": [23.7515, 90.426], "Basabo": [23.742, 90.4305], "Kamalapur Station": [23.732, 90.4262],
  "Motijheel Shapla Chattar": [23.7265, 90.4217], "Gulistan": [23.7247, 90.4118], "Sadarghat": [23.7085, 90.411], "Sayedabad": [23.7155, 90.4262], "Jatrabari": [23.7105, 90.4355],
};
const TRIPS = `Mirpur 10 > Motijheel Shapla Chattar|Mirpur 10 > Gulshan 2|Mirpur 10 > Farmgate|Mirpur 10 > Uttara House Building|Mirpur 10 > Dhanmondi 27
Mirpur 1 > Shahbag|Mirpur 1 > Gulshan 1|Mirpur 1 > Science Lab|Mirpur 1 > Banani Kakoli|Pallabi > Karwan Bazar
Pallabi > Mohakhali Bus Terminal|Pallabi > New Market|Uttara House Building > Motijheel Shapla Chattar|Uttara House Building > Farmgate|Uttara House Building > Gulshan 2
Uttara House Building > Dhanmondi 27|Uttara House Building > Rampura Bridge|Abdullahpur > Banani Kakoli|Abdullahpur > Shahbag|Airport Station > Karwan Bazar
Airport Station > Gulshan 1|Airport Station > Kamalapur Station|Khilkhet > Malibagh|Khilkhet > Mirpur 10|Kuril Bishwa Road > Motijheel Shapla Chattar
Kuril Bishwa Road > Mohammadpur Bus Stand|Jamuna Future Park > Shahbag|Jamuna Future Park > Farmgate|Gabtoli > Motijheel Shapla Chattar|Gabtoli > Gulshan 1
Gabtoli > Sayedabad|Gabtoli > Airport Station|Shyamoli > Malibagh|Shyamoli > Badda Link Road|Agargaon > Kamalapur Station
Mohammadpur Bus Stand > Gulshan 2|Mohammadpur Bus Stand > Motijheel Shapla Chattar|Mohammadpur Bus Stand > Rampura Bridge|Dhanmondi 27 > Banani Kakoli|Dhanmondi 27 > Khilgaon
Science Lab > Gulshan 1|Azimpur > Mohakhali Bus Terminal|Lalbagh Fort > Farmgate|Sadarghat > Dhanmondi 27|Sadarghat > Gulshan 1
Jatrabari > Farmgate|Jatrabari > Gulshan 2|Jatrabari > Mirpur 10|Basabo > Dhanmondi 27|Gulistan > Mohakhali Bus Terminal`.split(/[|\n]/).map((t) => t.split(" > "));
// Changed on 25 December 2026 before any run: 30 of the 50 trips are used, because the quota left on
// the Google key is not known. Rule: the 1st, 3rd and 5th trip of every line above. Numbers stay the same.
const SELECTED = TRIPS.map((trip, i) => [i + 1, ...trip]).filter(([number]) => number % 5 !== 2 && number % 5 !== 4);

// Battery cases: 15 kWh, as in the other tables.
const CASES = {
  healthy: { soc: 90, soh: 0.95, temperatureC: 25 },
  worn: { soc: 30, soh: 0.7, temperatureC: 25 },
  healthyAt30: { soc: 30, soh: 0.95, temperatureC: 25 }, // with "worn": the effect of SoH alone
  hot: { soc: 90, soh: 0.95, temperatureC: 45 }, // with "healthy": the effect of temperature alone
};
const LIVE = [0.3, 0.3, 0.4], NO_STRESS = [0.5, 0.5, 0];
// Other score weights: is the GreenMile choice stable?
const WEIGHTS = { "Battery x 0.5": [0.375, 0.375, 0.25], "Battery x 1.5": [0.25, 0.25, 0.5], "Time x 0.5": [0.1765, 0.3529, 0.4706], "Time x 1.5": [0.3913, 0.2609, 0.3478], "Energy x 0.5": [0.3529, 0.1765, 0.4706], "Energy x 1.5": [0.2609, 0.3913, 0.3478] };
const RUNS = { evening: null, night: null, sunday: "2026-12-27T03:00:00Z" }; // null = live traffic; Sunday 09:00 in Dhaka = predicted
// ----------------------------------------------------------------

const DIR = fileURLToPath(new URL("../results/", import.meta.url));
const fileOf = (run) => `${DIR}dhaka-trips-${run}.json`;
const read = (run) => (fs.existsSync(fileOf(run)) ? JSON.parse(fs.readFileSync(fileOf(run), "utf8")) : null);
const straightKm = ([a, b], [c, d]) => { const r = Math.PI / 180, h = Math.sin(((c - a) * r) / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(((d - b) * r) / 2) ** 2; return 12742 * Math.asin(Math.sqrt(h)); };
const round = (x, n = 1) => Number(x.toFixed(n));
const above = (x, best) => (best > 0 ? round((x / best - 1) * 100) : 0);

// Our own results for one trip. Nothing that Google returned is kept.
export function compareTrip(routes) {
  const usable = routes.filter((r) => Number(r.distanceMeters) > 0 && parseFloat(r.duration) > 0);
  if (!usable.length) return { routes: 0 };
  const score = (c, w) => optimizeRoutes({ googleData: { routes: usable }, batteryId: "dhaka-test", ...c, realSoc: c.soc, realSoh: c.soh, temperatureSource: "sensor", activeTimeWeight: w[0], activeEnergyWeight: w[1], activeBatteryWeight: w[2], batteryCapacityKWh: 15 }).data;
  const spread = (key, list) => { const v = list.map((r) => r[key]); return above(Math.max(...v), Math.min(...v)); };
  const out = { routes: usable.length, trafficOnRoad: usable.every((r) => r.travelAdvisory?.speedReadingIntervals?.length > 0), cases: {} };
  for (const [name, c] of Object.entries(CASES)) {
    const d = score(c, LIVE), list = d.routes;
    const least = (key, tie) => list.reduce((best, r) => (r[key] < best[key] || (r[key] === best[key] && r[tie] < best[tie]) ? r : best)).routeIndex;
    if (!out.spreadPct) out.spreadPct = { length: spread("distanceMeters", list), time: spread("durationSeconds", list), energy: spread("estimatedEnergyWh", list) };
    const picks = { greenmile: d.recommendedRouteIndex, fastest: least("durationSeconds", "estimatedEnergyWh"), lowestEnergy: least("estimatedEnergyWh", "durationSeconds"), withoutStress: score(c, NO_STRESS).recommendedRouteIndex };
    const best = { t: Math.min(...list.map((r) => r.durationSeconds)), e: Math.min(...list.map((r) => r.estimatedEnergyWh)), i: Math.min(...list.map((r) => r.averageCRate)), soc: Math.max(...list.map((r) => r.projectedArrivalSoc)) };
    out.cases[name] = {
      level: d.recommendationLevel, picks,
      options: Object.fromEntries(Object.entries(picks).map(([option, i]) => { const r = list[i]; return [option, { extraTimePct: above(r.durationSeconds, best.t), extraEnergyPct: above(r.estimatedEnergyWh, best.e), extraCurrentPct: above(r.averageCRate, best.i), arrivalSocBelowBest: round(best.soc - r.projectedArrivalSoc, 2), arrivalSoc: Math.round(r.projectedArrivalSoc), keepsReserve: r.reserveSafe, feasible: r.feasible, stress: round(r.batteryStressScore, 4), trafficStress: round(r.trafficStressScore, 3) }]; })),
      otherWeights: Object.fromEntries(Object.entries(WEIGHTS).map(([k, w]) => [k, score(c, w).recommendedRouteIndex])),
    };
  }
  return out;
}

const askKey = () => new Promise((resolve) => {
  if (process.env.GOOGLE_ROUTES_API_KEY) return resolve(process.env.GOOGLE_ROUTES_API_KEY.trim());
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  rl.question("Paste your Google Routes key and press Enter (it stays hidden): ", (key) => { rl.close(); console.log(""); resolve(key.trim()); });
  rl._writeToOutput = () => {};
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const dhakaTime = () => new Date().toLocaleString("en-GB", { timeZone: "Asia/Dhaka" });

async function runTrips(run, key) {
  fs.mkdirSync(DIR, { recursive: true });
  let saved = read(run);
  if (saved && RUNS[run] === null && Object.keys(saved.trips).length < SELECTED.length && Date.now() - Date.parse(saved.started) > 2 * 3600e3) { fs.renameSync(fileOf(run), fileOf(`${run}-old-${Date.now()}`)); saved = null; }
  saved ??= { run, traffic: RUNS[run] ? "predicted by Google for Sunday 27 December 2026, 09:00" : "live", started: new Date().toISOString(), startedInDhaka: dhakaTime(), trips: {} };
  // The backend's own request is used. Only the predicted run adds a departure time to it.
  const realFetch = globalThis.fetch;
  if (RUNS[run]) globalThis.fetch = (url, o) => realFetch(url, { ...o, body: JSON.stringify({ ...JSON.parse(o.body), departureTime: RUNS[run] }) });
  let failures = 0;
  console.log(`\nRun "${run}" (${saved.traffic} traffic): ${SELECTED.length - Object.keys(saved.trips).length} requests to Google`);
  try {
    for (const [i, [number, from, to]] of SELECTED.entries()) {
      if (saved.trips[number]) continue;
      const [a, b] = [P[from], P[to]]; let answer, problem;
      for (let attempt = 0; attempt < 2 && !answer; attempt++) {
        if (attempt) await wait(3000);
        try {
          const { googleResponse, googleData } = await getGoogleRoutes({ apiKeys: [key], originLatitude: a[0], originLongitude: a[1], destinationLatitude: b[0], destinationLongitude: b[1] });
          if (googleResponse.ok) answer = googleData; else { problem = `${googleResponse.status} ${googleData?.error?.message ?? ""}`; if (googleResponse.status < 500) { console.log(`\nGoogle refused the request: ${problem}\nThe run has stopped, so no more quota is used. Finished trips are kept. Send this message to Claude, but never the key.`); return false; } }
        } catch (error) { problem = error.message; }
      }
      if (!answer) {
        console.log(`  ${i + 1}. ${from} to ${to}: failed (${problem})`);
        if (++failures >= 3) { console.log("\nThree trips failed, so the run has stopped. Check the internet connection and start it again: finished trips are kept."); return false; }
        continue;
      }
      saved.trips[number] = { from, to, straightKm: round(straightKm(a, b)), at: dhakaTime(), ...compareTrip(answer.routes ?? []) };
      saved.finishedInDhaka = dhakaTime();
      fs.writeFileSync(fileOf(run), JSON.stringify(saved, null, 1));
      console.log(`  ${i + 1}/${SELECTED.length} ${from} to ${to}: ${saved.trips[number].routes} route(s)`);
      await wait(300);
    }
  } finally { globalThis.fetch = realFetch; }
  const done = Object.keys(saved.trips).length;
  console.log(done === SELECTED.length ? `Finished. Saved: ${fileOf(run)}` : `${SELECTED.length - done} trip(s) failed. Start the same file again to repeat only those.`);
  return done === SELECTED.length;
}

const mean = (list) => (list.length ? round(list.reduce((s, x) => s + x, 0) / list.length, 2) : null);
export function summarise(saved) {
  const all = Object.values(saved.trips), trips = all.filter((t) => t.routes > 1);
  const result = { run: saved.run, traffic: saved.traffic, started: saved.startedInDhaka, trips: all.length, noRoute: all.filter((t) => t.routes === 0).length, oneRoute: all.filter((t) => t.routes === 1).length, compared: trips.length, meanSpreadPct: Object.fromEntries(["length", "time", "energy"].map((k) => [k, mean(trips.map((t) => t.spreadPct[k]))])), trafficOnRoad: trips.filter((t) => t.trafficOnRoad).length, cases: {} };
  for (const name of Object.keys(CASES)) {
    const c = trips.map((t) => t.cases[name]), others = ["fastest", "lowestEnergy", "withoutStress"];
    result.cases[name] = {
      levels: c.reduce((n, x) => ({ ...n, [x.level]: (n[x.level] || 0) + 1 }), {}),
      greenmileDiffersFrom: Object.fromEntries(others.map((o) => [o, c.filter((x) => x.picks.greenmile !== x.picks[o]).length])),
      means: Object.fromEntries(["greenmile", ...others].map((o) => [o, { ...Object.fromEntries(["extraTimePct", "extraEnergyPct", "extraCurrentPct", "arrivalSocBelowBest", "arrivalSoc", "stress", "trafficStress"].map((k) => [k, k === "stress" ? round(c.reduce((s, x) => s + x.options[o][k], 0) / (c.length || 1), 4) : mean(c.map((x) => x.options[o][k]))])), belowReserve: c.filter((x) => !x.options[o].keepsReserve).length }])),
      otherWeightsChangeChoice: Object.fromEntries(Object.keys(WEIGHTS).map((k) => [k, c.filter((x) => x.otherWeights[k] !== x.picks.greenmile).length])),
    };
  }
  const changed = (a, b) => trips.filter((t) => t.cases[a].picks.greenmile !== t.cases[b].picks.greenmile).length;
  result.choiceChangedBy = { sohAt30Percent: changed("healthyAt30", "worn"), temperature: changed("healthy", "hot") };
  return result;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const runs = process.argv.slice(2);
  if (runs[0] === "summary") { for (const run of Object.keys(RUNS)) { const saved = read(run); if (saved) console.log(JSON.stringify(summarise(saved), null, 1)); } }
  else if (!runs.length || runs.some((r) => !(r in RUNS))) console.log(`Choose from: ${Object.keys(RUNS).join(", ")}, summary`);
  else {
    const key = await askKey();
    if (key.length < 20) console.log("No key was given, so nothing was sent.");
    else {
      const left = runs.reduce((n, run) => n + SELECTED.length - Object.keys(read(run)?.trips ?? {}).length, 0);
      console.log(`This will send ${left} requests to Google. To cancel, close this window within 5 seconds.`);
      await wait(5000);
      for (const run of runs) if (!(await runTrips(run, key))) break;
    }
  }
}
