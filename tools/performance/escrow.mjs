import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
import { Contract, ContractFactory, id } from "ethers";
import { connect, artifact } from "../../tests/helpers/blockchain.mjs";

const total = 1000000n;
const operations = [
  "create", "predict", "open", "contributeA", "contributeB", "report1", "vote1A", "vote1B",
  "finalize1", "payout", "report2", "vote2A", "vote2B", "finalize2", "refundA", "refundB",
];

export async function chainBackend(modelHashes) {
  const ctx = await connect({ embedded: true });
  const [author, a, b] = await Promise.all([ctx.author, ctx.a, ctx.b].map(s => s.getAddress()));
  const deploy = async (name, args) => {
    const { abi, bytecode } = artifact(name);
    const contract = await new ContractFactory(abi, bytecode, ctx.admin).deploy(...args);
    await contract.waitForDeployment();
    return contract;
  };
  try {
    const registry = await deploy("PredictionRegistry", [await ctx.admin.getAddress()]);
    const factory = await deploy("CampaignFactory", [registry.target]);
    await (await registry.setFactory(factory.target)).wait();
    await (await registry.setOracle(await ctx.oracle.getAddress(), true)).wait();
    const versions = [];
    for (const hash of modelHashes) {
      const receipt = await (await registry.registerModel(hash, "file:models/")).wait();
      assert.equal((await registry.models(hash)).enabled, true);
      versions.push({ hash, transactionHash: receipt.hash });
    }
    const blockTime = async () => (await ctx.rpc.getBlock("latest")).timestamp;
    const create = async (label, count = 2) => {
      const hash = id(label);
      const bps = Array.from({ length: count }, () => Math.floor(10000 / count));
      if (count === 2) bps.splice(0, 2, 4000, 6000);
      bps[count - 1] += 10000 - bps.reduce((sum, n) => sum + n, 0);
      const receipt = await (await factory.connect(ctx.author).createCampaign(
        hash, total, await blockTime() + 3600, 60, 120, bps,
      )).wait();
      const log = receipt.logs.find(log => log.address === factory.target);
      return { hash, receipt, contract: new Contract(factory.interface.parseLog(log).args.campaign,
        artifact("Campaign").abi, ctx.author) };
    };
    return {
      versions, registry: registry.target, close: ctx.close,
      async run(label, probability) {
        let campaign;
        let input;
        const send = async promise => (await (await promise).wait());
        const actions = [
          async () => {
            const created = await create(label);
            campaign = created.contract;
            input = created.hash;
            return created.receipt;
          },
          async () => send(registry.connect(ctx.oracle).publishPrediction(campaign.target,
            Math.round(probability * 10000), input, modelHashes[0], id(label + "-audit"), await blockTime() + 3600)),
          () => send(campaign.startFunding()),
          () => send(campaign.connect(ctx.a).contribute({ value: 600000n })),
          () => send(campaign.connect(ctx.b).contribute({ value: 400000n })),
          () => send(campaign.submitReport(id(label + "-1"))),
          () => send(campaign.connect(ctx.a).vote(true)),
          () => send(campaign.connect(ctx.b).vote(true)),
          () => send(campaign.finalizeMilestone()),
          () => send(campaign.withdrawPayout(author)),
          () => send(campaign.submitReport(id(label + "-2"))),
          () => send(campaign.connect(ctx.a).vote(false)),
          () => send(campaign.connect(ctx.b).vote(false)),
          () => send(campaign.finalizeMilestone()),
          () => send(campaign.connect(ctx.a).claimRefund(a)),
          () => send(campaign.connect(ctx.b).claimRefund(b)),
        ];
        const rows = [];
        let simulatedClockMs = 0;
        for (const [index, action] of actions.entries()) {
          if ([8, 13].includes(index)) {
            const start = performance.now();
            await ctx.rpc.send("evm_increaseTime", [61]);
            await ctx.rpc.send("evm_mine", []);
            simulatedClockMs += performance.now() - start;
          }
          const start = performance.now();
          const receipt = await action();
          assert.equal(receipt.status, 1);
          rows.push({ operation: operations[index], ms: performance.now() - start,
            gas: Number(receipt.gasUsed), hash: receipt.hash });
        }
        assert.equal(await campaign.totalReleased(), 400000n);
        assert.equal(await campaign.totalRefunded(), 600000n);
        assert.equal(await ctx.rpc.getBalance(campaign.target), 0n);
        return { rows, simulatedClockMs };
      },
      async gas() {
        const rows = [];
        for (const count of [1, 2, 5, 10, 20]) {
          for (let repeat = 1; repeat <= 5; repeat++) {
            const before = Number(await factory.campaignCount());
            const { receipt } = await create(`gas-${count}-${repeat}`, count);
            rows.push({ count, repeat, existingRecords: before, gas: Number(receipt.gasUsed), hash: receipt.hash });
          }
        }
        return rows;
      },
    };
  } catch (error) {
    await ctx.close();
    throw error;
  }
}

export async function sqliteBackend(file) {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE IF NOT EXISTS operations (
    campaign TEXT, position INTEGER, name TEXT, value INTEGER,
    PRIMARY KEY(campaign,position)
  )`);
  const insert = db.prepare("INSERT INTO operations VALUES (?, ?, ?, ?)");
  const money = { contributeA: 600000, contributeB: 400000, payout: -400000, refundA: -360000, refundB: -240000 };
  const count = db.prepare("SELECT count(*) AS n FROM operations WHERE campaign = ?");
  const server = createServer((request, response) => {
    try {
      const url = new URL(request.url, "http://127.0.0.1");
      const name = url.searchParams.get("action");
      const label = url.searchParams.get("campaign");
      const position = operations.indexOf(name);
      if (request.method !== "POST" || url.pathname !== "/operations" || !label || position < 0) {
        response.writeHead(400).end();
        return;
      }
      const score = Number(url.searchParams.get("score"));
      if (name === "predict" && (!Number.isInteger(score) || score < 0 || score > 10000)) {
        response.writeHead(400).end();
        return;
      }
      db.exec("BEGIN IMMEDIATE");
      try {
        if (count.get(label).n !== position) {
          db.exec("ROLLBACK");
          response.writeHead(409).end();
          return;
        }
        insert.run(label, position, name, name === "predict" ? score : money[name] ?? 0);
        db.exec("COMMIT");
        response.writeHead(204).end();
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } catch {
      response.writeHead(500).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const route = `http://127.0.0.1:${server.address().port}/operations`;
  return {
    async close() {
      server.close();
      await once(server, "close");
      db.close();
    },
    async run(label, probability) {
      const rows = [];
      for (const name of operations) {
        const start = performance.now();
        const query = new URLSearchParams({ campaign: label, action: name,
          score: String(Math.round(probability * 10000)) });
        const response = await fetch(route + "?" + query, { method: "POST", signal: AbortSignal.timeout(10000) });
        assert.equal(response.status, 204, name);
        rows.push({ operation: name, ms: performance.now() - start });
      }
      const balance = db.prepare("SELECT sum(value) AS total FROM operations WHERE campaign = ? AND name != 'predict'").get(label);
      assert.equal(balance.total, 0);
      return { rows };
    },
  };
}
