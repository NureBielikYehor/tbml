import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { contentDatabasePath } from "../server/content.mjs";
import { Contract } from "ethers";
import { provider } from "../server/chain.mjs";

const base = process.env.APP_URL || "http://127.0.0.1:3000";
async function post(path, body, headers = {}) {
  return fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
}
const input = { title: "API integrity verification", description: "A complete independent description for a local protocol integrity test campaign.",
  goalEth: "1", budgetGoal: 1000, durationDays: 30, category: "Art", main_category: "Art", country: "US", currency: "USD",
  milestoneBps: [4000, 6000], milestoneTitles: ["Prototype", "Delivery"] };

test("JSON-RPC proxy supports the batches used by browser ethers providers", async () => {
  const response = await post("/rpc", [
    { jsonrpc: "2.0", id: 101, method: "eth_chainId", params: [] },
    { jsonrpc: "2.0", id: 102, method: "eth_accounts", params: [] },
  ]);
  assert.equal(response.status, 200);
  const values = await response.json();
  assert.equal(values.find(x => x.id === 101).result, "0x7a69");
  assert.equal(values.find(x => x.id === 102).result.length, 3);
});

test("foreign origins, non-JSON RPC bodies, oversized inputs and invalid amounts are rejected", async () => {
  assert.equal((await post("/api/metadata", input, { Origin: "https://unrelated.example" })).status, 403);
  assert.equal((await fetch(base + "/rpc", { method: "POST", body: "untrusted form" })).status, 400);
  assert.equal((await post("/api/metadata", { ...input, goalEth: "-1" })).status, 400);
  assert.equal((await post("/api/metadata", { ...input, description: "x".repeat(300000) })).status, 413);
});

test("content corruption is detected instead of serving substituted metadata", async () => {
  const response = await post("/api/metadata", input); assert.equal(response.status, 201);
  const saved = await response.json();
  const db = new DatabaseSync(contentDatabasePath());
  const original = db.prepare("SELECT body FROM content WHERE hash = ?").get(saved.hash).body;
  try {
    db.prepare("UPDATE content SET body = ? WHERE hash = ?").run("{}", saved.hash);
    const result = await fetch(base + "/api/content/" + saved.hash);
    assert.equal(result.status, 400);
    assert.match((await result.json()).error, /integrity/);
  } finally { db.prepare("UPDATE content SET body = ? WHERE hash = ?").run(original, saved.hash); db.close(); }
  assert.equal((await fetch(base + "/api/content/" + saved.hash)).status, 200);
});

test("oracle refuses a contract whose immutable parameters differ from the hashed metadata", async () => {
  const saved = await (await post("/api/metadata", input)).json();
  const config = await (await fetch(base + "/api/config")).json();
  const rpc = provider();
  try {
    const factory = new Contract(config.factory, config.abi.CampaignFactory, await rpc.getSigner(1));
    const m = saved.metadata;
    await (await factory.createCampaign(saved.hash, m.goalWei, m.fundingDeadline, m.votingDuration + 60,
                                       m.submissionWindow, m.milestoneBps)).wait();
    const address = await factory.campaigns((await factory.campaignCount()) - 1n);
    const result = await post(`/api/campaigns/${address}/score`, {});
    assert.equal(result.status, 400);
    assert.match((await result.json()).error, /metadata mismatch/);
    const registry = new Contract(config.registry, config.abi.PredictionRegistry, rpc);
    assert.equal((await registry.predictions(address)).publishedAt, 0n);
  } finally { rpc.destroy(); }
});

test("model endpoint returns hashed artifact metadata and validation-selected model", async () => {
  const response = await fetch(base + "/api/model");
  assert.equal(response.status, 200);
  const model = await response.json();
  assert.match(model.modelHash, /^0x[a-f0-9]{64}$/);
  assert.ok(model.metrics[model.selected].test.roc_auc > 0.5);
});

test("catalog includes selectable categories and currencies", async () => {
  const catalog = await (await fetch(base + "/api/catalog")).json();
  assert.ok(catalog.categories.length);
  assert.ok(catalog.currencies.includes("USD"));
});

test("listing rejects a fractional offset", async () => {
  assert.equal((await fetch(base + "/api/campaigns?offset=0.5")).status, 400);
});

test("unregistered campaigns have no readable decision history", async () => {
  assert.equal((await fetch(base + "/api/campaigns/0x0000000000000000000000000000000000000000/decisions")).status, 400);
});

test("unknown transaction hash reports unavailable receipt", async () => {
  assert.equal((await fetch(base + "/api/transactions/0x" + "0".repeat(64))).status, 404);
});

test("report bodies are validated", async () => {
  assert.equal((await post("/api/reports", { body: "too brief" })).status, 400);
});

test("unknown API routes return JSON instead of an HTML page", async () => {
  const response = await post("/api/unknown-action", {});
  assert.equal(response.status, 404);
  assert.match(response.headers.get("content-type"), /application\/json/);
  assert.ok((await response.json()).error);
});

test("campaign summaries distinguish lifetime collection, balance, credited tranches and refunds", async () => {
  const list = await (await fetch(base + "/api/campaigns")).json();
  for (const item of list.campaigns) {
    assert.ok(BigInt(item.balance) >= 0n);
    assert.ok(BigInt(item.refunded) >= 0n);
    assert.ok(BigInt(item.released) >= BigInt(item.authorCredit));
    assert.ok(BigInt(item.balance) >= BigInt(item.authorCredit));
    assert.equal(BigInt(item.total), BigInt(item.balance) + BigInt(item.released) - BigInt(item.authorCredit) + BigInt(item.refunded));
    assert.match(item.blockHash, /^0x[0-9a-fA-F]{64}$/);
    assert.ok(Number.isInteger(item.blockNumber));
  }
});

test("block snapshots never hide corruption or recovery of off-chain content", async () => {
  const list = await (await fetch(base + "/api/campaigns")).json();
  const item = list.campaigns.find(row => row.metadata.description !== "Metadata unavailable");
  assert.ok(item);
  const route = `/api/campaigns/${item.address}`;
  const warm = await (await fetch(base + route)).json();
  const db = new DatabaseSync(contentDatabasePath());
  const original = db.prepare("SELECT body FROM content WHERE hash = ?").get(item.metadataHash).body;
  try {
    db.prepare("UPDATE content SET body = ? WHERE hash = ?").run("{}", item.metadataHash);
    const corrupted = await (await fetch(base + route)).json();
    assert.ok(corrupted.blockNumber >= warm.blockNumber);
    assert.equal(corrupted.metadata.description, "Metadata unavailable");
    assert.equal(corrupted.total, warm.total);
  } finally {
    db.prepare("UPDATE content SET body = ? WHERE hash = ?").run(original, item.metadataHash);
    db.close();
  }
  const recovered = await (await fetch(base + route)).json();
  assert.deepEqual(recovered.metadata, warm.metadata);
});

test("two simultaneous score requests reuse one on-chain decision with a verified explanation", async () => {
  const saved = await (await post("/api/metadata", input)).json();
  const config = await (await fetch(base + "/api/config")).json();
  const rpc = provider();
  try {
    const factory = new Contract(config.factory, config.abi.CampaignFactory, await rpc.getSigner(1));
    const m = saved.metadata;
    const transaction = await factory.createCampaign(saved.hash, m.goalWei, m.fundingDeadline,
      m.votingDuration, m.submissionWindow, m.milestoneBps);
    const receipt = await transaction.wait();
    const address = factory.interface.parseLog(receipt.logs.find(log => log.address === config.factory)).args.campaign;
    const route = `/api/campaigns/${address}`;
    const replies = await Promise.all([post(route + "/score", {}), post(route + "/score", {})]);
    assert.deepEqual(replies.map(reply => reply.status), [200, 200]);
    const [first, second] = await Promise.all(replies.map(reply => reply.json()));
    assert.equal(first.transactionHash, second.transactionHash);
    assert.equal(second.reused, true);
    const { decisions } = await (await fetch(base + route + "/decisions")).json();
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0].inputHash, saved.hash);
    assert.equal(decisions[0].auditHash, first.auditHash);
    const proof = await (await fetch(base + "/api/transactions/" + first.transactionHash)).json();
    assert.equal(proof.status, 1);
    assert.equal(proof.from.toLowerCase(), config.oracle.toLowerCase());
    const explanation = first.prediction.explanation;
    assert.equal(explanation.features.length, 7);
    const reconstructed = explanation.reference_probability
      + explanation.features.reduce((sum, feature) => sum + feature.probability_delta, 0);
    assert.ok(Math.abs(reconstructed - first.prediction.probability) < 1e-8);
  } finally { rpc.destroy(); }
});

test("browser RPC excludes privileged Hardhat controls and administrative senders", async () => {
  const config = await (await fetch(base + "/api/config")).json();
  const reply = await (await post("/rpc", [
    { jsonrpc: "2.0", id: 1, method: "hardhat_reset", params: [] },
    { jsonrpc: "2.0", id: 2, method: "eth_sendTransaction", params: [{ from: config.admin, to: config.factory }] },
  ])).json();
  assert.deepEqual(reply.map(row => row.error.code), [-32601, -32601]);
});


test("the public API does not expose chain clock controls", async () => {
  assert.equal((await post("/api/dev/advance", { seconds: 3600 })).status, 404);
});
