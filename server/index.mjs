import express from "express";
import fs from "node:fs";
import { isAddress, Wallet } from "ethers";
import { artifact, contract, deployment, jsonSafe, provider, requireLocalChain, validateDeployment } from "./chain.mjs";
import { campaignMetadata, readContent, saveContent } from "./content.mjs";
import { PythonWorker } from "./worker.mjs";
import { confirmSigned, decisions, logOracle, predictionOutbox, readWithRetry, recoverPendingPredictions } from "./oracle.mjs";

const app = express();
const port = Number(process.env.PORT || 3000);
const rpc = provider();
await requireLocalChain(rpc);
const config = deployment();
await validateDeployment(rpc, config);
const factory = contract("CampaignFactory", config.factory, rpc);
const registry = contract("PredictionRegistry", config.registry, rpc);
const worker = new PythonWorker();
const oracle = process.env.ORACLE_PRIVATE_KEY ? new Wallet(process.env.ORACLE_PRIVATE_KEY, rpc) : null;
const registryStart = config.registryBlock ?? 0;
const browserAccounts = (await rpc.send("eth_accounts", [])).slice(1, 4).map(address => address.toLowerCase());
const readMethods = new Set(["eth_chainId", "eth_accounts", "eth_blockNumber", "eth_call", "eth_estimateGas",
  "eth_getBalance", "eth_getBlockByHash", "eth_getBlockByNumber", "eth_getCode", "eth_getLogs",
  "eth_getTransactionByHash", "eth_getTransactionCount", "eth_getTransactionReceipt", "eth_feeHistory",
  "eth_gasPrice", "eth_maxPriorityFeePerGas", "net_version"]);
function browserRpcAllowed(method, params) {
  if (readMethods.has(method)) return true;
  return method === "eth_sendTransaction" && browserAccounts.includes(String(params[0]?.from).toLowerCase());
}
const outbox = predictionOutbox(config);
let queue = Promise.resolve();
function serial(task) { const result = queue.then(task); queue = result.catch(() => {}); return result; }
app.disable("x-powered-by");
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'");
  if (req.method !== "GET" && req.headers.origin && ![`http://localhost:${port}`, `http://127.0.0.1:${port}`].includes(req.headers.origin)) {
    return res.status(403).json({ error: "Cross-origin writes are not allowed" });
  }
  next();
});
app.use(express.json({ limit: "256kb" }));
app.post("/rpc", async (req, res) => {
  const isBatch = Array.isArray(req.body);
  const requests = isBatch ? req.body : [req.body];
  if (!req.is("application/json") || requests.length === 0 || requests.length > 50 ||
      !requests.every(item => item && typeof item.method === "string" && Array.isArray(item.params || []))) {
    return res.status(400).json({ error: "Invalid JSON-RPC request" });
  }
  const replies = await Promise.all(requests.map(async item => {
    try {
      const params = item.params || [];
      if (!browserRpcAllowed(item.method, params)) return { jsonrpc: "2.0", id: item.id,
        error: { code: -32601, message: "Method unavailable through the browser proxy" } };
      if (item.method === "eth_accounts") return { jsonrpc: "2.0", id: item.id, result: browserAccounts };
      return { jsonrpc: "2.0", id: item.id, result: await rpc.send(item.method, params) };
    } catch (error) {
      const detail = error.info?.error || error.error;
      return { jsonrpc: "2.0", id: item.id, error: { code: detail?.code ?? -32000,
        message: detail?.message || error.shortMessage || error.message, data: detail?.data || error.data } };
    }
  }));
  res.json(isBatch ? replies : replies[0]);
});
app.get("/api/config", async (req, res) => {
  const accounts = await rpc.send("eth_accounts", []);
  res.json({ ...config, walletRpc: process.env.RPC_URL || "http://127.0.0.1:8545", accounts, blockTime: (await rpc.getBlock("latest")).timestamp,
    abi: Object.fromEntries(["Campaign", "CampaignFactory", "PredictionRegistry"].map(name => [name, artifact(name).abi])) });
});
app.get("/api/transactions/:hash", async (req, res) => {
  const hash = req.params.hash;
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error("Invalid transaction hash");
  const receipt = await rpc.getTransactionReceipt(hash);
  if (!receipt) return res.status(404).json({ error: "Transaction receipt not available" });
  res.json({ chainId: config.chainId, hash: receipt.hash, status: receipt.status,
    block: receipt.blockNumber, from: receipt.from, to: receipt.to, gasUsed: String(receipt.gasUsed) });
});
app.get("/api/model", (req, res) => res.status(worker.metadata ? 200 : 503).json(worker.metadata || { error: worker.error || "ML model is loading" }));
app.get("/api/catalog", (req, res) => {
  const path = "data/processed/catalog.json";
  res.json(fs.existsSync(path) ? JSON.parse(fs.readFileSync(path)) : { categories: [{ category: "Product Design", main_category: "Design" }], currencies: ["USD"], countries: ["US"] });
});
app.get("/api/content/:hash", (req, res) => res.json(readContent(req.params.hash)));
app.post("/api/metadata", async (req, res) => {
  const value = campaignMetadata(req.body, (await rpc.getBlock("latest")).timestamp);
  res.status(201).json({ hash: saveContent(value), metadata: value });
});
app.post("/api/reports", (req, res) => {
  if (typeof req.body.body !== "string" || req.body.body.trim().length < 10 || req.body.body.length > 100000) throw new Error("Report must contain 10–100000 characters");
  const value = { type: "milestone-report", body: req.body.body.trim(), createdAt: new Date().toISOString() };
  res.status(201).json({ hash: saveContent(value), report: value });
});
async function campaignAt(address, blockTag = "latest") {
  if (!isAddress(address) || !await registry.campaigns(address, { blockTag })) throw new Error("Unknown campaign");
  return contract("Campaign", address, rpc);
}
// Coalesce simultaneous reads of the same confirmed block. Off-chain content is
// deliberately re-read and verified on every request, never trusted from cache.
let cachedBlock;
const snapshots = new Map();
function blockRead(block, key, read) {
  if (cachedBlock !== block.hash) { snapshots.clear(); cachedBlock = block.hash; }
  if (!snapshots.has(key)) {
    if (snapshots.size >= 256) snapshots.delete(snapshots.keys().next().value);
    const promise = Promise.resolve().then(read);
    snapshots.set(key, promise);
    promise.catch(() => { if (snapshots.get(key) === promise) snapshots.delete(key); });
  }
  return snapshots.get(key);
}
async function summary(address, block = undefined) {
  block ??= await rpc.getBlock("latest");
  const snapshot = await blockRead(block, `campaign:${address.toLowerCase()}`, async () => {
    const at = { blockTag: block.number };
    const campaign = await campaignAt(address, block.number);
    const [state, metadataHash, goal, total, released, refunded, balance, author, credit, index, count, deadline, submissionDeadline, pool, prediction] = await Promise.all([
      campaign.state(at), campaign.metadataHash(at), campaign.goal(at), campaign.totalContributed(at), campaign.totalReleased(at),
      campaign.totalRefunded(at), rpc.getBalance(address, block.number), campaign.author(at), campaign.authorCredit(at), campaign.currentMilestone(at), campaign.milestoneCount(at), campaign.fundingDeadline(at),
      campaign.submissionDeadline(at), campaign.refundPool(at), registry.predictions(address, at),
    ]);
    const milestones = await Promise.all(Array.from({ length: Number(count) }, async (_, i) => {
      const m = await campaign.milestones(i, at);
      return { amount: m.amount, reportHash: m.reportHash, voteDeadline: m.voteDeadline,
        yesWeight: m.yesWeight, noWeight: m.noWeight, status: Number(m.status) };
    }));
    return jsonSafe({ address, blockNumber: block.number, blockHash: block.hash, state: Number(state), metadataHash, goal, total, released, refunded, balance, author, authorCredit: credit,
      currentMilestone: Number(index), fundingDeadline: deadline, submissionDeadline, refundPool: pool, milestones,
      prediction: prediction.publishedAt === 0n ? null : { valid: await registry.hasValidPrediction(address, at), scoreBps: Number(prediction.scoreBps), modelHash: prediction.modelHash,
        auditHash: prediction.auditHash, publishedAt: prediction.publishedAt, expiresAt: prediction.expiresAt } });
  });
  let metadata; try { metadata = readContent(snapshot.metadataHash); } catch { metadata = { title: address, description: "Metadata unavailable" }; }
  return { ...snapshot, metadata };
}
app.get("/api/campaigns", async (req, res) => {
  const requestedOffset = Number(req.query.offset ?? 0);
  if (!Number.isSafeInteger(requestedOffset) || requestedOffset < 0) throw new Error("Invalid offset");
  const block = await rpc.getBlock("latest");
  const count = await blockRead(block, "count", async () => Number(await factory.campaignCount({ blockTag: block.number })));
  const offset = Math.min(count, requestedOffset);
  const addresses = await blockRead(block, `page:${offset}`, () => Promise.all(Array.from({ length: Math.min(50, count - offset) }, (_, i) => factory.campaigns(count - 1 - offset - i, { blockTag: block.number }))));
  res.json({ count, campaigns: await Promise.all(addresses.map(address => summary(address, block))), blockTime: block.timestamp });
});
app.get("/api/campaigns/:address", async (req, res) => res.json(await summary(req.params.address)));
app.get("/api/campaigns/:address/decisions", async (req, res) => {
  const campaign = await campaignAt(req.params.address);
  res.json({ decisions: await decisions(registry, campaign.target, registryStart) });
});
app.post("/api/campaigns/:address/score", async (req, res) => {
  const result = await serial(async () => {
    const campaign = await campaignAt(req.params.address);
    await recoverPendingPredictions(rpc, outbox);
    if (await campaign.state() !== 0n) throw new Error("Only draft campaigns can receive a new prediction");
    const inputHash = await readWithRetry(() => campaign.metadataHash());
    const address = campaign.target.toLowerCase();
    const current = await readWithRetry(() => registry.predictions(campaign.target));
    const now = (await readWithRetry(() => rpc.getBlock("latest"))).timestamp;
    if (current.publishedAt !== 0n && current.inputHash === inputHash &&
        current.modelHash === worker.metadata?.modelHash && current.expiresAt > BigInt(now) &&
        await registry.hasValidPrediction(campaign.target)) {
      const records = await decisions(registry, campaign.target, registryStart);
      const record = records.find(record => record.auditHash === current.auditHash);
      if (!record) throw new Error("On-chain decision event is unavailable");
      logOracle("reused", { address, transactionHash: record.transactionHash });
      return { ...record, prediction: readContent(current.auditHash), reused: true };
    }
    const metadata = readContent(inputHash);
    if (metadata.type !== "campaign" || BigInt(metadata.goalWei) !== await campaign.goal() ||
        BigInt(metadata.fundingDeadline) !== await campaign.fundingDeadline() ||
        BigInt(metadata.votingDuration) !== await campaign.votingDuration() ||
        BigInt(metadata.submissionWindow) !== await campaign.submissionWindow() ||
        metadata.milestoneBps.length !== Number(await campaign.milestoneCount())) throw new Error("Campaign metadata mismatch");
    let allocated = 0n;
    for (let index = 0; index < metadata.milestoneBps.length; index++) {
      const expected = index + 1 === metadata.milestoneBps.length ? BigInt(metadata.goalWei) - allocated :
        BigInt(metadata.goalWei) * BigInt(metadata.milestoneBps[index]) / 10000n;
      if ((await campaign.milestones(index)).amount !== expected) throw new Error("Milestone metadata mismatch");
      allocated += expected;
    }
    if (!oracle || oracle.address.toLowerCase() !== config.oracle.toLowerCase()) {
      throw Object.assign(new Error("Oracle signing configuration is unavailable"), { status: 503 });
    }
    logOracle("requested", { address, inputHash });
    const prediction = await worker.predict({ goal: metadata.budgetGoal, duration_days: metadata.durationDays,
      launch_at: metadata.launchAt, category: metadata.category, main_category: metadata.main_category,
      country: metadata.country, currency: metadata.currency, description: metadata.description });
    if (!Number.isFinite(prediction.probability) || prediction.probability < 0 || prediction.probability > 1) throw new Error("Invalid model output");
    const admin = await rpc.getSigner(0);
    const model = await registry.models(prediction.modelHash);
    if (!model.manifestURI) {
      const manifestHash = saveContent({ type: "model-manifest", ...worker.metadata });
      await (await registry.connect(admin).registerModel(prediction.modelHash, `/api/content/${manifestHash}`)).wait();
    }
    const computedAt = (await rpc.getBlock("latest")).timestamp;
    const audit = { type: "model-decision", version: 1, campaign: req.params.address.toLowerCase(), chainId: 31337,
      inputHash, ...prediction, computedAt };
    const auditHash = saveContent(audit);
    const scoreBps = Math.round(prediction.probability * 10000);
    const call = await registry.connect(oracle).publishPrediction.populateTransaction(campaign.target, scoreBps,
      inputHash, prediction.modelHash, auditHash, computedAt + 86400);
    const prepared = await readWithRetry(() => oracle.populateTransaction(call));
    const raw = await oracle.signTransaction(prepared);
    outbox.store(address, raw);
    logOracle("signed", { address, auditHash });
    const receipt = await confirmSigned(rpc, raw);
    if (!receipt) throw Object.assign(new Error("Prediction confirmation is pending"), { status: 503 });
    outbox.clear(address);
    if (receipt.status !== 1) throw new Error("Prediction transaction reverted");
    logOracle("confirmed", { address, transactionHash: receipt.hash, auditHash });
    return { prediction, auditHash, transactionHash: receipt.hash, scoreBps };
  }).catch(error => {
    logOracle("failed", { address: req.params.address, code: error.code || "request_failed" });
    throw error;
  });
  res.json(result);
});
app.get("/vendor/ethers.js", (req, res) => res.sendFile("ethers.min.js", { root: "node_modules/ethers/dist" }));
app.use("/api", (req, res) => res.status(404).json({ error: "API route not found" }));
app.use(express.static("web"));
app.use((error, req, res, next) => {
  console.error(error.shortMessage || error.message);
  res.status(error.status || 400).json({ error: error.shortMessage || error.message || "Request failed" });
});
const server = app.listen(port, "127.0.0.1", () => console.log(`tbml: http://127.0.0.1:${port}`));
function close() { outbox.close(); worker.close(); rpc.destroy(); server.close(() => process.exit(0)); }
process.on("SIGINT", close); process.on("SIGTERM", close);
