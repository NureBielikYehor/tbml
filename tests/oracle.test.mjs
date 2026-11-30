import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transaction, Wallet } from "ethers";
import { confirmSigned, predictionOutbox, recoverPendingPredictions } from "../server/oracle.mjs";

test("the oracle persists one signed transaction and retries identical bytes", async () => {
  const directory = mkdtempSync(join(tmpdir(), "stepfund-oracle-"));
  const before = process.env.CONTENT_DB;
  const logBefore = process.env.ORACLE_JOURNAL;
  process.env.CONTENT_DB = join(directory, "content.sqlite3");
  process.env.ORACLE_JOURNAL = join(directory, "oracle.ndjson");
  try {
    const deployment = { deployedAt: "test-deployment" };
    const wallet = Wallet.createRandom();
    const raw = await wallet.signTransaction({
      chainId: 31337, type: 0, to: wallet.address, gasLimit: 21000, gasPrice: 1, nonce: 0,
    });
    const hash = Transaction.from(raw).hash;
    const first = predictionOutbox(deployment);
    first.store(wallet.address, raw);
    assert.throws(() => first.store(wallet.address, raw));
    first.close();
    const afterRestart = predictionOutbox(deployment);
    try {
      const broadcast = [];
      const receipt = { hash, status: 1 };
      const rpc = {
        async getTransactionReceipt(requestHash) {
          assert.equal(requestHash, hash);
          return broadcast.length ? receipt : null;
        },
        async broadcastTransaction(bytes) {
          broadcast.push(bytes);
          if (broadcast.length === 1) throw Object.assign(new Error("connection lost after submit"), { code: "NETWORK_ERROR" });
        },
        async waitForTransaction(requestHash) {
          assert.equal(requestHash, hash);
          return receipt;
        },
      };
      assert.equal(await confirmSigned(rpc, afterRestart.get(wallet.address)), receipt);
      assert.deepEqual(broadcast, [raw, raw]);
      assert.equal(await confirmSigned(rpc, afterRestart.get(wallet.address)), receipt);
      assert.deepEqual(broadcast, [raw, raw]);
      afterRestart.clear(wallet.address);
      assert.equal(afterRestart.get(wallet.address), undefined);
    } finally { afterRestart.close(); }
  } finally {
    if (before === undefined) delete process.env.CONTENT_DB; else process.env.CONTENT_DB = before;
    if (logBefore === undefined) delete process.env.ORACLE_JOURNAL; else process.env.ORACLE_JOURNAL = logBefore;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("recovery resolves older nonce assignments across different campaigns", async () => {
  const directory = mkdtempSync(join(tmpdir(), "stepfund-oracle-order-"));
  const previousDb = process.env.CONTENT_DB;
  const previousJournal = process.env.ORACLE_JOURNAL;
  process.env.CONTENT_DB = join(directory, "content.sqlite3");
  process.env.ORACLE_JOURNAL = join(directory, "oracle.ndjson");
  const db = predictionOutbox({ deployedAt: "test-deployment" });
  try {
    const wallet = Wallet.createRandom();
    const campaigns = [Wallet.createRandom().address, Wallet.createRandom().address];
    const expected = [];
    for (let nonce = 0; nonce < campaigns.length; nonce++) {
      const raw = await wallet.signTransaction({
        chainId: 31337, type: 0, to: campaigns[nonce], gasLimit: 21000, gasPrice: 1, nonce,
      });
      db.store(campaigns[nonce], raw);
      expected.push(raw);
    }
    const broadcast = [];
    const rpc = {
      async getTransactionReceipt() { return null; },
      async broadcastTransaction(raw) { broadcast.push(raw); },
      async waitForTransaction(hash) { return { hash, status: 1 }; },
    };
    await recoverPendingPredictions(rpc, db);
    assert.deepEqual(broadcast, expected);
    assert.deepEqual(db.list(), []);
  } finally {
    db.close();
    if (previousDb === undefined) delete process.env.CONTENT_DB; else process.env.CONTENT_DB = previousDb;
    if (previousJournal === undefined) delete process.env.ORACLE_JOURNAL; else process.env.ORACLE_JOURNAL = previousJournal;
    rmSync(directory, { recursive: true, force: true });
  }
});
