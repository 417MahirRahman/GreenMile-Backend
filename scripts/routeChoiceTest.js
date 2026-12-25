// Does the battery-stress term or battery health change the recommended route on realistic choices for ONE trip,
// and what does it cost? Runs the real optimizeRoutes() on 10,000 CONSTRUCTED trips (fixed seed,
// not real Dhaka trips). Each trip has 2 or 3 routes of similar length and time but different traffic.
// No network, no database. Usage: node scripts/routeChoiceTest.js
import { optimizeRoutes } from "../src/services/routeOptimizationService.js";

let state = 2026;
const random = () => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const between = (low, high) => low + (high - low) * random();
const seconds = (route) => parseInt(route.duration, 10);

const trips = [];
while (trips.length < 10000) {
  const length = between(3, 20), congestion = random(), count = random() < 0.5 ? 2 : 3;
  const routes = Array.from({ length: count }, (_, index) => {
    const km = length * (index ? between(1, 1.25) : 1), speed = between(24, 40);
    // Slow sections run at half and jams at a quarter of the free-flow speed.
    const slow = congestion * random() * 0.6, jam = congestion * random() * 0.4;
    const free = (km / speed) * 3600, points = 10000;
    const slowFrom = Math.round((1 - slow - jam) * points), jamFrom = Math.round((1 - jam) * points);
    return {
      distanceMeters: Math.round(km * 1000), staticDuration: `${free.toFixed(0)}s`,
      duration: `${(free * (1 - slow - jam + slow * 2 + jam * 4)).toFixed(0)}s`, congested: slow + jam,
      travelAdvisory: { speedReadingIntervals: [
        { startPolylinePointIndex: 0, endPolylinePointIndex: slowFrom, speed: "NORMAL" },
        { startPolylinePointIndex: slowFrom, endPolylinePointIndex: jamFrom, speed: "SLOW" },
        { startPolylinePointIndex: jamFrom, endPolylinePointIndex: points, speed: "TRAFFIC_JAM" }] },
    };
  });
  const fastest = Math.min(...routes.map(seconds));
  const close = routes.filter((route) => seconds(route) <= 1.25 * fastest);
  if (close.length > 1) trips.push(close);
}

const run = (routes, soc, soh, [time, energy, battery]) => optimizeRoutes({ googleData: { routes }, batteryId: "test", soc, soh, realSoc: soc, realSoh: soh, batteryCapacityKWh: 15, activeTimeWeight: time, activeEnergyWeight: energy, activeBatteryWeight: battery }).data;
const mean = (list) => list.reduce((sum, value) => sum + value, 0) / list.length;
const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
const percent = (value) => `${(100 * value).toFixed(1)}%`;
const lowest = (routes, score) => routes.reduce((best, route, index) => (score(route) < score(routes[best]) ? index : best), 0);
const compare = (name, results, a, b) => {
  const changed = results.map((_, index) => index).filter((index) => a[index] !== b[index]);
  const change = (field) => changed.map((index) => results[index].routes[a[index]][field] / results[index].routes[b[index]][field] - 1);
  console.log(`  ${name}: different in ${percent(changed.length / results.length)}` + (changed.length ? `; then median time ${percent(median(change("durationSeconds")))}, energy ${percent(median(change("estimatedEnergyWh")))}, congested share ${percent(mean(changed.map((index) => trips[index][a[index]].congested - trips[index][b[index]].congested)))}` : ""));
};

const GREENMILE = [0.3, 0.3, 0.4], NO_STRESS = [0.5, 0.5, 0];
console.log(`${trips.length} trips: ${trips.filter((trip) => trip.length === 2).length} with 2 routes, ${trips.filter((trip) => trip.length === 3).length} with 3 routes`);
for (const [soc, soh] of [[90, 0.95], [90, 0.8], [90, 0.7], [30, 0.8]]) {
  const results = trips.map((trip) => run(trip, soc, soh, GREENMILE));
  const rules = {
    "GreenMile": results.map((data) => data.recommendedRouteIndex),
    "no stress term": trips.map((trip) => run(trip, soc, soh, NO_STRESS).recommendedRouteIndex),
    "fastest": results.map(({ routes }) => lowest(routes, (route) => route.durationSeconds)),
    "lowest energy": results.map(({ routes }) => lowest(routes, (route) => route.estimatedEnergyWh)),
  };
  console.log(`\nSoC ${soc}%, SoH ${soh}`);
  for (const [name, picks] of Object.entries(rules)) {
    const chosen = results.map((data, index) => data.routes[picks[index]]);
    console.log(`  ${name.padEnd(16)} ${(mean(chosen.map((route) => route.durationSeconds)) / 60).toFixed(2)} min, ${mean(chosen.map((route) => route.estimatedEnergyWh)).toFixed(0)} Wh, congested ${percent(mean(picks.map((pick, index) => trips[index][pick].congested)))}, stress ${mean(chosen.map((route) => route.batteryStressScore)).toFixed(4)}`);
  }
  compare("GreenMile vs no stress term", results, rules.GreenMile, rules["no stress term"]);
  compare("GreenMile vs fastest", results, rules.GreenMile, rules.fastest);
}

console.log("\nHow often lower SoH alone changes the recommendation (and in how many of these the healthy-battery choice falls below the reserve)");
for (const soc of [25, 30, 35, 40, 50, 90]) {
  const data = [0.95, 0.8, 0.7].map((soh) => trips.map((trip) => run(trip, soc, soh, GREENMILE)));
  const text = [1, 2].map((k) => {
    const changed = trips.map((_, index) => index).filter((index) => data[k][index].recommendedRouteIndex !== data[0][index].recommendedRouteIndex);
    return `${changed.length} (${percent(changed.length / trips.length)}, ${changed.filter((index) => !data[k][index].routes[data[0][index].recommendedRouteIndex].reserveSafe).length} by the reserve)`;
  });
  console.log(`  SoC ${soc}%: SoH 0.95 to 0.80 ${text[0]}; 0.95 to 0.70 ${text[1]}`);
}
