import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { setTimeout } from "node:timers/promises";
import { Contract, JsonRpcProvider, Wallet, id, parseEther } from "ethers";
import { artifact } from "../../server/chain.mjs";

// This experiment creates five empty drafts on the existing teaching deployment.
// No transaction transfers funds. Only Sepolia network fees are used.
const state = JSON.parse(readFileSync("data/local/lab2-11155111.json", "utf8"));
const rpc = new JsonRpcProvider(process.env.SEPOLIA_RPC_URL, undefined, { cacheTimeout: -1 });
const file = "reports/lab4/sepolia-latency.json";
const results = [];
try {
  assert.equal((await rpc.getNetwork()).chainId, 11155111n);
  assert.equal(state.chainId, 11155111);
  const author = new Wallet(process.env.SEPOLIA_AUTHOR_KEY, rpc);
  assert.equal(author.address.toLowerCase(), state.author.toLowerCase());
  assert.notEqual(await rpc.getCode(state.factory), "0x");
  const factory = new Contract(state.factory, artifact("CampaignFactory").abi, author);
  const balance = await rpc.getBalance(author.address);
  const maxSpend = parseEther("0.004");
  let fees = 0n;
  mkdirSync("reports/lab4", { recursive: true });
  for (let repeat = 1; repeat <= 5; repeat++) {
    const latest = await rpc.getBlock("latest");
    const args = [id("StepFund LR4 measured draft " + randomUUID()), 1000000n, latest.timestamp + 3600, 60, 120, [4000, 6000]];
    const gasLimit = (await factory.createCampaign.estimateGas(...args)) * 115n / 100n;
    const { maxFeePerGas, maxPriorityFeePerGas } = await rpc.getFeeData();
    assert.ok(maxFeePerGas && maxPriorityFeePerGas !== null);
    assert.ok(fees + gasLimit * maxFeePerGas <= maxSpend && fees + gasLimit * maxFeePerGas < balance,
      "Sepolia gas exceeds the experiment cap or available test ETH");
    const start = performance.now();
    const tx = await factory.createCampaign(...args, { gasLimit, maxFeePerGas, maxPriorityFeePerGas });
    const sentMs = performance.now() - start;
    const deadline = Date.now() + 180000;
    let receipt;
    while (!(receipt = await rpc.getTransactionReceipt(tx.hash))) {
      if (Date.now() >= deadline) throw new Error("Confirmation timed out for " + tx.hash);
      await setTimeout(1000);
    }
    assert.equal(receipt.status, 1);
    fees += receipt.fee;
    results.push({ repeat, hash: tx.hash, block: receipt.blockNumber,
      ms: performance.now() - start, sentMs, gas: Number(receipt.gasUsed), feeWei: String(receipt.fee) });
    writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), chainId: 11155111, factory: state.factory,
      operation: "CampaignFactory.createCampaign", receiptPollMs: 1000, results }, null, 2) + "\n");
    console.log("Confirmed", repeat, tx.hash);
  }
} finally {
  rpc.destroy();
}
