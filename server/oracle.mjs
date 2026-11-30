import { appendFileSync, mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Transaction } from "ethers";
import { dirname } from "node:path";

export function logOracle(event, fields = {}) {
  const journal = process.env.ORACLE_JOURNAL || "data/local/oracle.ndjson";
  mkdirSync(dirname(journal), { recursive: true });
  appendFileSync(journal, JSON.stringify({ at: new Date().toISOString(), event, ...fields }) + "\n");
}

export async function readWithRetry(action) {
  for (let attempt = 1; ; attempt++) {
    try { return await action(); }
    catch (error) {
      if (attempt >= 3 || !["NETWORK_ERROR", "TIMEOUT", "SERVER_ERROR"].includes(error.code)) throw error;
      logOracle("rpc_retry", { attempt, code: error.code });
      await new Promise(resolve => setTimeout(resolve, 200 * attempt));
    }
  }
}

export async function decisions(registry, address, fromBlock) {
  const event = registry.filters.PredictionPublished(address);
  const logs = await readWithRetry(() => registry.queryFilter(event, fromBlock));
  return logs.reverse().map(log => ({
    transactionHash: log.transactionHash, blockNumber: log.blockNumber,
    modelHash: log.args.modelHash, inputHash: log.args.inputHash, auditHash: log.args.auditHash,
    scoreBps: Number(log.args.scoreBps), expiresAt: Number(log.args.expiresAt),
  }));
}

// Store the exact signed transaction before the first broadcast. Replays submit
// the same hash, even if the process stopped during the first broadcast.
export function predictionOutbox(deployment) {
  const filename = process.env.CONTENT_DB || "data/local/content.sqlite3";
  mkdirSync(dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec("CREATE TABLE IF NOT EXISTS oracle_outbox (deployment TEXT, campaign TEXT, raw TEXT NOT NULL, PRIMARY KEY(deployment, campaign))");
  const scope = deployment.deployedAt;
  return {
    list: () => db.prepare("SELECT campaign, raw FROM oracle_outbox WHERE deployment = ? ORDER BY rowid").all(scope),
    get: campaign => db.prepare("SELECT raw FROM oracle_outbox WHERE deployment = ? AND campaign = ?").get(scope, campaign)?.raw,
    store: (campaign, raw) => db.prepare("INSERT INTO oracle_outbox VALUES (?, ?, ?)").run(scope, campaign, raw),
    clear: campaign => db.prepare("DELETE FROM oracle_outbox WHERE deployment = ? AND campaign = ?").run(scope, campaign),
    close: () => db.close(),
  };
}

export async function confirmSigned(rpc, raw) {
  const hash = Transaction.from(raw).hash;
  const existing = await readWithRetry(() => rpc.getTransactionReceipt(hash));
  if (existing) return existing;
  try {
    await readWithRetry(() => rpc.broadcastTransaction(raw));
  } catch (error) {
    const found = await readWithRetry(() => rpc.getTransactionReceipt(hash));
    if (found) return found;
    if (!["NONCE_EXPIRED", "REPLACEMENT_UNDERPRICED", "UNKNOWN_ERROR"].includes(error.code)) throw error;
    // A provider may reject a duplicate broadcast while the original is pending.
    if (!await readWithRetry(() => rpc.getTransaction(hash))) throw error;
  }
  return readWithRetry(() => rpc.waitForTransaction(hash, 1, 15000));
}

// The signing address is shared by all campaigns. Resolve old nonce assignments
// before preparing a new transaction, regardless of the requested campaign.
export async function recoverPendingPredictions(rpc, outbox) {
  for (const { campaign, raw } of outbox.list()) {
    const receipt = await confirmSigned(rpc, raw);
    if (!receipt) throw Object.assign(new Error("Prediction confirmation is pending"), { status: 503 });
    outbox.clear(campaign);
    logOracle("recovered", { address: campaign, transactionHash: receipt.hash, status: receipt.status });
  }
}
