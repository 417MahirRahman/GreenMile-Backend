// Re-computes report Tables 5.7 to 5.10 by running the real optimizeRoutes()
// on the five fixture routes (tests/helpers/scenarios.js). No network, no database.
// Usage: node scripts/routeSensitivity.js
import fs from "node:fs";
import { googleRoutes } from "../tests/helpers/scenarios.js";

const load = async (env = {}) => {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  const mod = await import(`../src/services/routeOptimizationService.js?${new URLSearchParams(env)}`);
  process.env = saved;
  return mod.optimizeRoutes;
};
const optimize = await load();
// 25 C is the reference battery temperature (heat multiplier 1.0) unless a table varies it.
const run = (soc, soh, weights = [0.3, 0.3, 0.4], fn = optimize, temperatureC = 25) => fn({ googleData: { routes: googleRoutes }, batteryId: "fixture", soc, soh, realSoc: soc, realSoh: soh, temperatureC, temperatureSource: "sensor", activeTimeWeight: weights[0], activeEnergyWeight: weights[1], activeBatteryWeight: weights[2], batteryCapacityKWh: 15 }).data;
const pick = (d) => `Route ${d.recommendedRouteIndex + 1}`;

console.log("Table 5.7  Route scores at 90% SoC, SoH 0.95");
for (const r of run(90, 0.95).routes) console.log(`  Route ${r.routeIndex + 1}: ${r.distanceKm} km, ${r.durationSeconds} s, ${r.estimatedEnergyWh} Wh, arrival ${r.projectedArrivalSoc}%, ${r.averageCRate}C, stress ${r.batteryStressScore}, score ${r.finalScore}${r.recommended ? "  <- recommended" : ""}`);

console.log("\nTable 5.8  Battery-condition scenarios");
for (const [soc, soh] of [[90, 0.95], [21, 0.95], [0.5, 0.5]]) {
  const d = run(soc, soh); const best = d.routes[d.recommendedRouteIndex];
  console.log(`  SoC ${soc}%, SoH ${soh}: ${pick(d)}, stress ${best.batteryStressScore}, ${d.recommendationLevel}`);
}

console.log("\nTable 5.9  Effect of SoH at 22% SoC");
for (const soh of [1, 0.9, 0.8, 0.7, 0.6, 0.5]) {
  const d = run(22, soh);
  console.log(`  SoH ${soh.toFixed(2)}: Route 1 arrival ${d.routes[0].projectedArrivalSoc}%, Route 2 arrival ${d.routes[1].projectedArrivalSoc}%, ${d.recommendationLevel}, ${pick(d)}`);
}
const at90 = [0.95, 0.5].map((soh) => run(90, soh).routes[1].finalScore);
console.log(`  (90% SoC: Route 2 score SoH 0.95 = ${at90[0]}, SoH 0.50 = ${at90[1]}, change ${(at90[1] - at90[0]).toFixed(4)})`);

console.log("\nTable 5.10  Selected route under different score weights");
const norm = (w) => { const s = w.reduce((a, b) => a + b, 0); return w.map((x) => Number((x / s).toFixed(4))); };
const base = [0.3, 0.3, 0.4];
const sets = [["Default", base], ["Time x 0.5", norm([0.15, 0.3, 0.4])], ["Time x 1.5", norm([0.45, 0.3, 0.4])], ["Energy x 0.5", norm([0.3, 0.15, 0.4])], ["Energy x 1.5", norm([0.3, 0.45, 0.4])], ["Battery x 0.5", norm([0.3, 0.3, 0.2])], ["Battery x 1.5", norm([0.3, 0.3, 0.6])], ["Equal", [1 / 3, 1 / 3, 1 / 3]], ["Time only", [1, 0, 0]], ["Energy only", [0, 1, 0]], ["Battery only", [0, 0, 1]]];
for (const [name, w] of sets) console.log(`  ${name.padEnd(14)} (${w.map((x) => x.toFixed(2)).join(", ")}): ${[[90, 0.95], [21, 0.95], [22, 0.6]].map(([soc, soh]) => pick(run(soc, soh, w))).join(" | ")}`);

console.log("\nParameter sensitivity (auxiliary power, reserve)");
for (const aux of ["0", "100", "400"]) { const fn = await load({ EV_AUXILIARY_POWER_W: aux }); console.log(`  Aux ${aux} W: 90% -> ${pick(run(90, 0.95, base, fn))}, 21% -> ${pick(run(21, 0.95, base, fn))}`); }
{ const fn = await load({ EV_MIN_RESERVE_SOC: "25" }); const d = run(22, 0.6, base, fn); console.log(`  Reserve 25%: 22% SoC, SoH 0.60 -> ${pick(d)}, ${d.recommendationLevel}`); }

console.log("\nBattery temperature (90% SoC, SoH 0.95)");
for (const t of [25, 35, 45]) { const d = run(90, 0.95, base, optimize, t); console.log(`  ${t} C: factor ${d.battery.temperatureStressFactor}, stress ${d.routes.map((r) => r.batteryStressScore).join(" / ")}, score ${d.routes.map((r) => r.finalScore).join(" / ")}, ${pick(d)}`); }

console.log("\nWith and without the stress score (time and energy at 0.50 each)");
for (const t of [25, 35, 45]) {
  let total = 0; const changed = [];
  for (let i = 1; i <= 200; i++) for (let j = 0; j <= 50; j++) {
    const soc = i * 0.5, soh = 0.5 + j * 0.01; total++;
    const a = pick(run(soc, soh, base, optimize, t)), b = pick(run(soc, soh, [0.5, 0.5, 0], optimize, t));
    if (a !== b) changed.push(`${soc}%/${soh.toFixed(2)}: ${b} -> ${a}`);
  }
  console.log(`  ${t} C: recommendation changed in ${changed.length} of ${total} SoC and SoH combinations ${changed.slice(0, 3).join("; ")}`);
}

// The five battery-stress weights in steps of 0.1 (1,001 sets that add up to 1), on every SoC and SoH
// case of Tables 5.8 and 5.9. Only the weight constants change, in a temporary in-memory copy.
console.log("\nBattery-stress weights on the five fixture routes (cases of Tables 5.8 and 5.9)");
const STRESS_NAMES = ["DEPLETION", "HEALTH", "CURRENT", "RESERVE", "TRAFFIC"];
const source = fs.readFileSync(new URL("../src/services/routeOptimizationService.js", import.meta.url), "utf8");
const loadStressWeights = async (weights) => {
  const code = STRESS_NAMES.reduce((text, name, i) => {
    const pattern = new RegExp(`const STRESS_${name}_WEIGHT = [\\d.]+;`);
    if (!pattern.test(text)) throw new Error(`STRESS_${name}_WEIGHT was not found in the live code`);
    return text.replace(pattern, `const STRESS_${name}_WEIGHT = ${weights[i]};`);
  }, source);
  return (await import(`data:text/javascript,${encodeURIComponent(code)}`)).optimizeRoutes;
};
const cases = [[90, 0.95], [21, 0.95], [0.5, 0.5], ...[1, 0.9, 0.8, 0.7, 0.6, 0.5].map((soh) => [22, soh])];
const changedSets = { 25: [], 45: [] };
let weightSets = 0;
for (let a = 0; a <= 10; a++) for (let b = 0; a + b <= 10; b++) for (let c = 0; a + b + c <= 10; c++) for (let d = 0; a + b + c + d <= 10; d++) {
  const weights = [a, b, c, d, 10 - a - b - c - d].map((x) => x / 10);
  const fn = await loadStressWeights(weights); weightSets++;
  for (const t of [25, 45]) if (cases.some(([soc, soh]) => pick(run(soc, soh, base, fn, t)) !== pick(run(soc, soh, base, optimize, t)))) changedSets[t].push(weights);
}
for (const t of [25, 45]) {
  const sets = changedSets[t];
  console.log(`  ${t} C: ${sets.length} of ${weightSets} weight sets change a selected route${sets.length ? `, all with a current weight of at least ${Math.min(...sets.map((w) => w[2])).toFixed(2)}` : ""}`);
}
