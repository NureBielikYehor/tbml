import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";

const localValidation = "reports/lab2/sepolia-validation.json";
const evidence = JSON.parse(readFileSync(existsSync(localValidation)
  ? localValidation : "benchmarks/lab4/sepolia.json", "utf8"));
assert.equal(evidence.chainId, 11155111);
const records = evidence.receipts ?? evidence.samples;
assert.ok(records.length >= 5, "Sepolia evidence needs at least five receipts.");
const key = process.env.ETHERSCAN_API_KEY;
if (!key) throw new Error("Configure ETHERSCAN_API_KEY as in LR2.");
async function read(action, params) {
  const query = new URLSearchParams({ chainid: "11155111", module: "proxy", action, ...params, apikey: key });
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch("https://api.etherscan.io/v2/api?" + query, { signal: AbortSignal.timeout(10000) });
      const payload = await response.json();
      if (!response.ok || typeof payload.result !== "object" || !payload.result) throw new Error("Historical response unavailable");
      return payload.result;
    } catch {
      if (attempt === 3) throw new Error(`Etherscan could not return ${action}`);
      await setTimeout(1500);
    } finally { await setTimeout(550); }
  }
}
const samples = [];
const blocks = new Map();
async function block(number) {
  if (!blocks.has(number)) {
    const value = await read("eth_getBlockByNumber", { tag: "0x" + number.toString(16), boolean: "false" });
    blocks.set(number, Number(BigInt(value.timestamp)));
  }
  return blocks.get(number);
}
for (const record of records) {
  const value = await read("eth_getTransactionReceipt", { txhash: record.hash });
  assert.equal(value.status, "0x1");
  assert.equal(value.transactionHash.toLowerCase(), record.hash.toLowerCase());
  const number = Number(BigInt(value.blockNumber));
  const timestamp = await block(number);
  const nextTimestamp = await block(number + 1);
  samples.push({ operation: record.action ?? record.operation, hash: record.hash, block: number, timestamp,
    nextTimestamp, firstToSecondConfirmationSeconds: nextTimestamp - timestamp, gas: Number(BigInt(value.gasUsed)) });
}
mkdirSync("reports/lab4", { recursive: true });
writeFileSync("reports/lab4/sepolia.json", JSON.stringify({
  at: new Date().toISOString(), chainId: 11155111, samples,
  scope: "Historical on-chain duration from inclusion to the following block. No submission-time measurements or transaction broadcasts.",
}, null, 2) + "\n");
console.log("Sepolia receipts and subsequent blocks verified:", samples.length);
