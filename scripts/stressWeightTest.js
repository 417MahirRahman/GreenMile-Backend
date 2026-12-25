// Controlled test of the five battery-stress weights (report Table 3.6, Section 5.6).
// The live formula is used unchanged: only the five weight constants are replaced, in a
// temporary in-memory copy of routeOptimizationService.js. No network, no database.
// This is a test, not tuning. The cases and weight sets below were committed before the first run.
// Usage: node scripts/stressWeightTest.js
import fs from "node:fs";

const NAMES = ["DEPLETION", "HEALTH", "CURRENT", "RESERVE", "TRAFFIC"];
const LIVE = [0.3, 0.15, 0.15, 0.25, 0.15];
const source = fs.readFileSync(new URL("../src/services/routeOptimizationService.js", import.meta.url), "utf8");

const load = async (weights) => {
  const code = NAMES.reduce((text, name, i) => {
    const pattern = new RegExp(`const STRESS_${name}_WEIGHT = ([\\d.]+);`);
    if (Number(text.match(pattern)?.[1]) !== LIVE[i]) throw new Error(`STRESS_${name}_WEIGHT is not ${LIVE[i]} in the live code`);
    return text.replace(pattern, `const STRESS_${name}_WEIGHT = ${weights[i]};`);
  }, source);
  return (await import(`data:text/javascript,${encodeURIComponent(code)}`)).optimizeRoutes;
};

// ---------------------------------------------------------------- constructed cases
// Every case is one trip with two routes: F is faster, G is gentler on the battery.
// They are made-up routes in which time and energy almost cancel. On a pair where one route is
// clearly faster, time decides and the test would say nothing about the stress weights.
const route = (km, seconds, staticSeconds = seconds, slow = 0, jam = 0) => ({
  distanceMeters: km * 1000,
  duration: `${seconds}s`,
  staticDuration: `${staticSeconds}s`,
  travelAdvisory: {
    speedReadingIntervals: [["NORMAL", 100 - slow - jam], ["SLOW", slow], ["TRAFFIC_JAM", jam]].reduce(
      (list, [speed, span]) => { const start = list.at(-1)?.endPolylinePointIndex ?? 0; return [...list, { startPolylinePointIndex: start, endPolylinePointIndex: start + span, speed }]; }, []),
  },
});
// Traffic pair: same length. F has a 25% delay, 30% slow and 10% jammed road; G is clear but slower.
const congested = route(10, 1500, 1200, 30, 10);
// Current pair: F is a longer, faster road with higher power; G is shorter and slower.
const highPower = route(13.1, 1080);
const CASES = [
  ["T1", 90, congested, route(10, 1530)], // clear road 2% slower
  ["T2", 90, congested, route(10, 1590)], // 6% slower
  ["T3", 90, congested, route(10, 1680)], // 12% slower
  ["C1", 90, highPower, route(10, 1224)], // time and energy favour F by about 1 point
  ["C2", 90, highPower, route(10, 1236)], // about 2 points
  ["C3", 90, highPower, route(10, 1260)], // about 4 points
  ["R1", 29, highPower, route(10, 1260)], // only G keeps the 20% reserve
  ["R2", 28, highPower, route(10, 1260)], // neither keeps the reserve
];

// ---------------------------------------------------------------- weight sets
const scaled = (i, factor) => { const w = LIVE.map((x, j) => (i === j ? x * factor : x)); const sum = w.reduce((a, b) => a + b); return w.map((x) => x / sum); };
const LABELS = ["Depletion", "Health load", "Current", "Reserve", "Traffic"];
const SETS = [
  ["Live weights", LIVE],
  ...LABELS.flatMap((label, i) => [[`${label} x 0`, scaled(i, 0)], [`${label} x 2`, scaled(i, 2)]]),
  ["Equal", [0.2, 0.2, 0.2, 0.2, 0.2]],
  ...LABELS.map((label, i) => [`${label} only`, LIVE.map((_, j) => (i === j ? 1 : 0))]),
];

const run = (optimize, [, soc, f, g], temperatureC) => optimize({ googleData: { routes: [f, g] }, batteryId: "constructed", soc, soh: 0.95, realSoc: soc, realSoh: 0.95, temperatureC, temperatureSource: "sensor", activeTimeWeight: 0.3, activeEnergyWeight: 0.3, activeBatteryWeight: 0.4, batteryCapacityKWh: 15 }).data;
const pick = (data) => "FG"[data.recommendedRouteIndex];

const live = await load(LIVE);
console.log("Constructed cases with the live weights (25 C)");
for (const c of CASES) {
  const d = run(live, c, 25);
  console.log(`  ${c[0]} SoC ${c[1]}%: ${d.recommendationLevel}, picks ${pick(d)}`);
  d.routes.forEach((r, i) => console.log(`     ${"FG"[i]}: ${r.distanceKm} km, ${r.durationSeconds} s, ${r.estimatedEnergyWh} Wh, arrival ${r.projectedArrivalSoc}%, D ${r.depletionRatio}, L ${r.healthAdjustedLoad}, I ${r.currentStress}, P ${r.reservePenalty}, T ${r.trafficStressScore}, stress ${r.batteryStressScore}, score ${r.finalScore}`));
}

console.log("\nSelected route by weight set (cases " + CASES.map((c) => c[0]).join(" ") + ")");
for (const [name, w] of SETS) {
  const fn = await load(w);
  console.log(`  ${name.padEnd(16)} ${w.map((x) => x.toFixed(2)).join("/")}  25 C: ${CASES.map((c) => pick(run(fn, c, 25))).join(" ")}   45 C: ${CASES.map((c) => pick(run(fn, c, 45))).join(" ")}`);
}

// Scaling: the score with any weights must equal the weighted sum of the five single-weight scores.
const singles = await Promise.all(LABELS.map((_, i) => load(LIVE.map((_, j) => (i === j ? 1 : 0)))));
const parts = [25, 45].map((t) => CASES.map((c) => singles.map((fn) => run(fn, c, t).routes.map((r) => r.batteryStressScore))));
let worst = 0, sets = 0; const changed = { 25: {}, 45: {} }, any = { 25: 0, 45: 0 };
for (let a = 0; a <= 10; a++) for (let b = 0; a + b <= 10; b++) for (let c = 0; a + b + c <= 10; c++) for (let d = 0; a + b + c + d <= 10; d++) {
  const w = [a, b, c, d, 10 - a - b - c - d].map((x) => x / 10); const fn = await load(w); sets++;
  [25, 45].forEach((t, ti) => {
    let hit = false;
    CASES.forEach((cs, ci) => {
      const data = run(fn, cs, t);
      data.routes.forEach((r, ri) => { worst = Math.max(worst, Math.abs(r.batteryStressScore - w.reduce((s, x, i) => s + x * parts[ti][ci][i][ri], 0))); });
      if (pick(data) !== pick(run(live, cs, t))) { changed[t][cs[0]] = (changed[t][cs[0]] || 0) + 1; hit = true; }
    });
    if (hit) any[t]++;
  });
}
console.log(`\nScaling: largest difference from the weighted sum ${worst.toFixed(6)} over ${sets} weight sets (scores are rounded to 4 decimals)`);
for (const t of [25, 45]) console.log(`Weight sets that change a selected route at ${t} C: ${any[t]} of ${sets}, by case ${JSON.stringify(changed[t])}`);

// Break-even: how much slower may the clear road be before the congested road is chosen?
console.log("\nLongest extra time at which the clear road is still chosen (traffic pair, 25 C)");
for (const [name, w] of SETS.filter(([n]) => n === "Live weights" || n.startsWith("Traffic"))) {
  const fn = await load(w); let extra = -1;
  while (extra < 600 && pick(run(fn, ["", 90, congested, route(10, 1500 + extra + 1)], 25)) === "G") extra++;
  console.log(`  ${name.padEnd(16)} ${extra < 0 ? "never chosen" : `${extra} s (${((extra / 1500) * 100).toFixed(1)}%)`}`);
}
