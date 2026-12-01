import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { performance } from "node:perf_hooks";
import { setTimeout } from "node:timers/promises";
import { PythonWorker } from "../../server/worker.mjs";
import { chainBackend, sqliteBackend } from "./escrow.mjs";

const directory = "data/measurements/performance";
mkdirSync(directory, { recursive: true });
const sha = file => "0x" + createHash("sha256").update(readFileSync(file)).digest("hex");
const modelHash = sha("models/bundle.joblib");
const alternativeHash = sha("models/gradient_boosting.joblib");
const run = randomUUID();
const save = (name, result) => writeFileSync(`${directory}/${name}.json`, JSON.stringify(result, null, 2) + "\n");
const feature = {
  goal: 10000, category: "Art Books", main_category: "Publishing", country: "US", currency: "USD",
  launch_at: "2017-01-15T12:00:00Z", duration_days: 30,
  description: "An illustrated art book celebrating independent artists, from prototype to print and delivery.",
};
const endpoint = new URL(process.env.APP_URL ?? "http://127.0.0.1:3000");
assert.equal(endpoint.protocol, "http:");
assert.ok(["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname), "Use a loopback API for the benchmark");
const base = endpoint.origin;
const config = await fetch(base + "/api/config", { signal: AbortSignal.timeout(5000) }).then(response => response.json()).catch(() => null);
assert.equal(config?.chainId, 31337, "Start StepFund on local Hardhat before measuring.");
const listing = await fetch(base + "/api/campaigns", { signal: AbortSignal.timeout(5000) });
assert.ok(listing.ok, "The campaign list must be reachable before measuring.");
const initial = await listing.json();
assert.ok(initial.count > 0, "Create a funded campaign before measuring, or run npm run test:workflow.");
const worker = new PythonWorker();
let chain, central;
try {
  for (let i = 0; !worker.metadata && !worker.error && i < 80; i++) await setTimeout(250);
  assert.equal(worker.metadata?.modelHash, modelHash, worker.error);
  chain = await chainBackend([modelHash, alternativeHash]);
  central = await sqliteBackend(`${directory}/central.sqlite3`);
  const pairs = [];
  for (let repeat = 1; repeat <= 5; repeat++) {
    const start = performance.now();
    const score = await worker.predict(feature);
    const predictionMs = performance.now() - start;
    const name = run + "-" + repeat;
    pairs.push({ repeat, predictionMs,
      blockchain: await chain.run(name, score.probability),
      central: await central.run(name, score.probability) });
    console.log("Scenario repeat", repeat);
  }
  save("systems", { at: new Date().toISOString(), node: process.version, machine: os.cpus()[0].model,
    scope: "Same inference reused per pair. EVM uses embedded Hardhat, SQLite uses loopback HTTP and durable commits. No interactive signing or real deadline waiting. SQLite reference implements a fixed scripted flow.",
    pairs, versions: chain.versions, localRegistry: chain.registry });
  save("gas", { at: new Date().toISOString(), rows: await chain.gas() });
  const load = [];
  for (const users of [10, 50, 100, 150]) {
    for (let repeat = 1; repeat <= 5; repeat++) {
      const start = performance.now();
      const requests = await Promise.all(Array.from({ length: users }, async (_, index) => {
        const begin = performance.now();
        const route = index % 2 === 0 ? "/api/config" : "/api/campaigns";
        try {
          const response = await fetch(base + route, { signal: AbortSignal.timeout(20000) });
          await response.arrayBuffer();
          return { route, status: response.status, ms: performance.now() - begin };
        } catch {
          return { route, status: 0, ms: performance.now() - begin };
        }
      }));
      load.push({ users, repeat, wallMs: performance.now() - start, requests });
    }
  }
  save("load", { at: new Date().toISOString(), scope: "Concurrent local read requests, one request per simulated user per burst", campaignCount: initial.count, load });
} finally {
  await central?.close();
  await chain?.close();
  worker.close();
}
