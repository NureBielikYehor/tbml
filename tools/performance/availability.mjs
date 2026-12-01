import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { Contract, JsonRpcProvider } from "ethers";
import { saveContent } from "../../server/content.mjs";

const url = new URL(process.env.APP_URL ?? "http://127.0.0.1:3000");
assert.equal(url.protocol, "http:");
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
const main = url.origin;
const config = await (await fetch(main + "/api/config")).json();
assert.equal(config.chainId, 31337);
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(new URL(config.walletRpc).hostname));
const deploymentFile = process.env.DEPLOYMENT_FILE || "data/local/deployment.json";
const deployment = JSON.parse(readFileSync(deploymentFile, "utf8"));
assert.equal(deployment.factory.toLowerCase(), config.factory.toLowerCase(), "Deployment file must match the running server");
const original = await (await fetch(main + "/api/campaigns")).json();
const campaign = original.campaigns.find(row => row.metadata.description !== "Metadata unavailable");
assert.ok(campaign, "Seed a campaign with readable metadata before checking availability.");
const contentPath = "/api/content/" + campaign.metadataHash;
const originalContent = await (await fetch(main + contentPath)).json();
const directory = mkdtempSync(join(tmpdir(), "stepfund-availability-"));
const rpc = new JsonRpcProvider(config.walletRpc, undefined, { cacheTimeout: -1 });
const port = Number(process.env.FAILURE_TEST_PORT ?? 3034);
const endpoint = `http://127.0.0.1:${port}`;

async function withFailedInstance(database, check) {
  const child = spawn(process.execPath, ["--env-file-if-exists=.env", "server/index.mjs"], {
    env: { ...process.env, DEPLOYMENT_FILE: deploymentFile, PORT: String(port), PYTHON: join(directory, "missing-python"),
      ORACLE_PRIVATE_KEY: "", CONTENT_DB: database, RPC_URL: config.walletRpc },
    stdio: "ignore",
  });
  const exited = once(child, "exit");
  try {
    let model;
    for (let i = 0; i < 40 && child.exitCode === null; i++) {
      try {
        model = await fetch(endpoint + "/api/model", { signal: AbortSignal.timeout(1000) });
        break;
      } catch { await setTimeout(150); }
    }
    assert.equal(child.exitCode, null);
    assert.equal(model?.status, 503);
    assert.ok((await model.json()).error);
    return await check();
  } finally {
    child.kill("SIGTERM");
    await exited;
  }
}

try {
  assert.equal((await rpc.getNetwork()).chainId, 31337n);
  const metadataDb = join(directory, "metadata.sqlite3");
  process.env.CONTENT_DB = metadataDb;
  const now = (await rpc.getBlock("latest")).timestamp;
  const metadata = { ...originalContent, fundingDeadline: now + 3600 };
  const inputHash = saveContent(metadata);
  const author = await rpc.getSigner(1);
  const factory = new Contract(config.factory, config.abi.CampaignFactory, author);
  const receipt = await (await factory.createCampaign(inputHash, metadata.goalWei, metadata.fundingDeadline,
    metadata.votingDuration, metadata.submissionWindow, metadata.milestoneBps)).wait();
  const event = receipt.logs.map(log => factory.interface.parseLog(log)).find(log => log?.name === "CampaignCreated");
  const draft = event.args.campaign;
  const draftContract = new Contract(draft, config.abi.Campaign, rpc);
  const registry = new Contract(config.registry, config.abi.PredictionRegistry, rpc);
  const rows = [];
  for (let repeat = 1; repeat <= 5; repeat++) {
    const unavailableOracleStatus = await withFailedInstance(metadataDb, async () => {
      const signing = await fetch(endpoint + `/api/campaigns/${draft}/score`, { method: "POST" });
      assert.equal(signing.status, 503);
      assert.match((await signing.json()).error, /Oracle signing configuration/);
      assert.equal(await draftContract.state(), 0n);
      assert.equal((await registry.predictions(draft)).publishedAt, 0n);
      return signing.status;
    });

    const database = join(directory, `blocked-${repeat}.sqlite3`);
    const storage = await withFailedInstance(database, async () => {
      // The disposable server has started, but hasn't opened its content connection yet.
      renameSync(database, database + ".saved");
      mkdirSync(database);
      const listing = await fetch(endpoint + "/api/campaigns", { signal: AbortSignal.timeout(2000) });
      assert.equal(listing.status, 200);
      const snapshot = await listing.json();
      assert.equal(snapshot.count, original.count + 1);
      const inspected = snapshot.campaigns.find(row => row.address === campaign.address);
      assert.equal(inspected.metadata.description, "Metadata unavailable");
      assert.equal(inspected.state, campaign.state);
      assert.equal(inspected.total, campaign.total);
      const missing = await fetch(endpoint + contentPath);
      assert.ok(!missing.ok);
      assert.match((await missing.json()).error, /database/i);
      const healthy = await fetch(main + contentPath);
      assert.equal(healthy.status, 200);
      assert.deepEqual(await healthy.json(), originalContent);
      return { chainListingStatus: listing.status, unavailableContentStatus: missing.status,
        healthyContentStatus: healthy.status, unchangedCampaignCount: snapshot.count, unchangedFundsAndState: true };
    });
    const healthy = await fetch(main + "/api/model");
    assert.equal(healthy.status, 200);
    rows.push({ repeat, unavailableModelStatus: 503, unavailableOracleStatus,
      draftUnchanged: true, healthyModelStatus: healthy.status, ...storage });
  }
  mkdirSync("data/measurements/performance", { recursive: true });
  writeFileSync("data/measurements/performance/availability.json", JSON.stringify({
    at: new Date().toISOString(),
    scope: "Disabled signing, missing Python and isolated SQLite outage. Verified chain state and healthy data.",
    rows,
  }, null, 2) + "\n");
  console.log("PASS: five model, oracle and storage availability checks");
} finally {
  rpc.destroy();
  rmSync(directory, { recursive: true, force: true });
}
