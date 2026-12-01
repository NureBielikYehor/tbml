import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { chromium } from "playwright";
import { JsonRpcProvider, Contract, formatEther } from "ethers";

const url = process.env.APP_URL || "http://127.0.0.1:3000";
const config = await (await fetch(url + "/api/config")).json();
const rpc = new JsonRpcProvider(config.walletRpc, undefined, { cacheTimeout: -1 });
assert.equal((await rpc.getNetwork()).chainId, 31337n);
const executablePath = process.env.CHROMIUM_BIN || [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
].find(existsSync);
const browser = await chromium.launch({
  ...(executablePath ? { executablePath } : {}),
  args: ["--disable-dev-shm-usage", "--disable-gpu"],
});
const folder = "data/measurements/browser";
await fs.mkdir(folder, { recursive: true });
const page = await browser.newPage({ viewport: { width: 1450, height: 1100 } });
const screenshots = [];
const pageErrors = [];
page.on("pageerror", error => pageErrors.push(error.message));

try {
  await page.exposeFunction("localTestRpc", async (method, params) => {
    try { return { result: await rpc.send(method, params) }; }
    catch (error) { return { error: error.info?.error ?? { code: -32000, message: error.shortMessage ?? error.message } }; }
  });
  await page.addInitScript(accounts => {
    let index = 1, chain = "0x1", added = false, rejectNext = false;
    const listeners = new Map();
    const emit = (event, value) => listeners.get(event)?.forEach(handler => handler(value));
    window.testWallet = {
      account(value) { index = value; emit("accountsChanged", [accounts[index]]); },
      reject() { rejectNext = true; },
      wrongNetwork() { chain = "0x1"; emit("chainChanged", chain); },
    };
    window.ethereum = {
      isMetaMask: true,
      on(event, handler) { listeners.set(event, [...(listeners.get(event) ?? []), handler]); },
      async request({ method, params = [] }) {
        if (["eth_accounts", "eth_requestAccounts"].includes(method)) return [accounts[index]];
        if (method === "eth_chainId") return chain;
        if (method === "wallet_addEthereumChain") { added = true; return null; }
        if (method === "wallet_switchEthereumChain") {
          if (!added) throw Object.assign(new Error("Unknown network"), { code: 4902 });
          chain = params[0].chainId;
          emit("chainChanged", chain);
          return null;
        }
        if (method === "eth_sendTransaction") {
          if (rejectNext) { rejectNext = false; throw Object.assign(new Error("User rejected"), { code: 4001 }); }
          if (params[0].from.toLowerCase() !== accounts[index].toLowerCase() || chain !== "0x7a69")
            throw new Error("Wrong test wallet signer or network");
        }
        const response = await window.localTestRpc(method, params);
        if (response.error) throw Object.assign(new Error(response.error.message), response.error);
        return response.result;
      },
    };
  }, config.accounts);
  const button = name => page.getByRole("button", { name, exact: typeof name === "string" });
  const campaign = page.locator("#detail-dialog");
  const audit = page.locator("#audit-dialog");
  const txPanel = page.locator("#detail-transaction");
  const title = "Escrow workflow / " + Date.now().toString(36);
  const waitText = (value, scope = page) => scope.getByText(value, { exact: false }).first().waitFor();
  const screenshot = async (name, transaction = false, region = page) => {
    let hash;
    if (transaction) {
      await txPanel.locator('a[href^="/api/transactions/"]').waitFor();
      hash = await txPanel.locator("a").innerText();
      const receipt = await rpc.getTransactionReceipt(hash);
      assert.equal(receipt?.status, 1);
      await page.waitForFunction(() => !document.querySelector("#detail-dialog .close").disabled);
    }
    console.log("Capture:", name);
    await region.screenshot({ path: folder + "/" + name + ".png", timeout: 15000 });
    screenshots.push({ step: name, ...(hash ? { transactionHash: hash } : {}) });
  };
  const write = async (name, action) => {
    const prior = await txPanel.locator("a").textContent({timeout: 400}).catch(() => null);
    await action();
    await page.waitForFunction(old => {
      const panel = document.querySelector("#detail-transaction");
      return panel.innerText.includes("Транзакцію підтверджено") && panel.querySelector("a")?.textContent !== old;
    }, prior);
    await screenshot(name, true);
  };
  const as = async index => {
    await page.evaluate(index => window.testWallet.account(index), index);
    await button(config.accounts[index].slice(0, 8) + "…").waitFor();
  };
  const closeDetail = () => campaign.getByRole("button", { name: "Закрити", exact: true }).click();
  const openDetail = () => page.getByRole("button", { name: new RegExp(title) }).click();

  await page.goto(url);
  await button("Підключити гаманець").click();
  await button(config.accounts[1].slice(0, 8) + "…").waitFor();
  await screenshot("01-wallet-connected");
  await button(/Створити кампанію/).click();
  await page.getByLabel("Назва", { exact: true }).fill(title);
  await page.getByLabel("Опис", { exact: true }).fill("An illustrated art book by independent artists. We will print our first edition and deliver books to supporters.");
  await page.getByLabel("Ціль збору, ETH").fill("10");
  await button(/Зберегти та створити в блокчейні/).click();
  await campaign.getByRole("heading", { name: title }).waitFor();
  await screenshot("02-campaign-created", true);
  const address = await campaign.locator("[data-campaign]").getAttribute("data-campaign");
  assert.ok(address);
  await closeDetail();
  await button("Кабінет автора").click();
  await openDetail();

  await button("Отримати прогноз моделі").click();
  await button("Рішення моделі").waitFor();
  await screenshot("03-oracle-prediction", true);
  await button("Рішення моделі").click();
  await waitText("Хеш пояснення перевірено", audit);
  await screenshot("04-model-explanation");
  await button("Закрити аудит").click();
  await button("Історія прогнозів").click();
  await waitText("Версія моделі", audit);
  await screenshot("05-on-chain-history");
  await button("Закрити аудит").click();
  await button("Перевірити дані кампанії").click();
  await waitText("Цілісність даних кампанії підтверджено.");

  await page.evaluate(() => window.testWallet.reject());
  await button(/Відкрити збір/).click();
  await waitText("Дію відхилено в гаманці", campaign);
  await screenshot("06-negative-wallet-rejection");
  await write("07-open-funding", () => button(/Відкрити збір/).click());
  await closeDetail();
  await as(2);
  await button("Кабінет вкладника").click();
  await openDetail();
  await page.getByLabel("Ваш внесок, ETH").fill("6");
  await write("08-first-contribution", () => button(/Підтримати кампанію/).click());
  await closeDetail();
  await as(3);
  await openDetail();
  await page.getByLabel("Ваш внесок, ETH").fill("4");
  await write("09-goal-reached", () => button(/Підтримати кампанію/).click());

  for (const [stage, vote, report, firstStep] of [
    [1, "Схвалити етап", "Створено прототип та підготовлено макет першого видання.", 10],
    [2, "Відхилити етап", "Друк не завершено, доставка примірників ще не відбулася.", 15],
  ]) {
    await closeDetail();
    await as(1);
    await button("Кабінет автора").click();
    await openDetail();
    await page.getByLabel("Звіт за етап").fill(report);
    await write(firstStep + "-report-" + stage, () => button(/Подати звіт/).click());
    for (const index of [2, 3]) {
      await closeDetail();
      await as(index);
      await button("Кабінет вкладника").click();
      await openDetail();
      await write((firstStep + index - 1) + "-vote-" + stage + "-" + index, () => button(vote).click());
      await waitText("Ваш голос уже зараховано", campaign);
    }
    await rpc.send("evm_increaseTime", [3601]);
    await rpc.send("evm_mine", []);
    await closeDetail();
    await button("Оновити ↻").click();
    await openDetail();
    await write((firstStep + 3) + "-finalize-" + stage, () => button("Підбити підсумки голосування").click());
    if (stage === 1) {
      await closeDetail();
      await as(1);
      await button("Кабінет автора").click();
      await openDetail();
      await write("14-first-tranche", () => button(/Отримати схвалений транш: 4 ETH/).click());
    }
  }
  for (const [index, value] of [[2, "3,6"], [3, "2,4"]]) {
    await closeDetail();
    await as(index);
    await button("Кабінет вкладника").click();
    await openDetail();
    await write((17 + index) + "-refund-" + index, () => button("Забрати повернення: " + value + " ETH").click());
    await waitText("Повернення за вашим внеском уже отримано", campaign);
  }
  const contract = new Contract(address, config.abi.Campaign, rpc);
  assert.equal(await rpc.getBalance(address), 0n);
  assert.equal(formatEther(await contract.totalReleased()), "4.0");
  assert.equal(formatEther(await contract.totalRefunded()), "6.0");
  await closeDetail();
  await waitText("Повернення виплачено", page.locator("#notifications"));
  await screenshot("21-event-notifications", false, page.locator("#feedback"));
  await page.evaluate(() => window.testWallet.wrongNetwork());
  await waitText("потрібна мережа 31337");
  await page.locator(".topbar").scrollIntoViewIfNeeded();
  await screenshot("22-wrong-network");
  assert.deepEqual(pageErrors, []);
  await fs.writeFile(folder + "/validation.json", JSON.stringify({
    executedAt: new Date().toISOString(), chain: 31337,
    wallet: "EIP-1193 test provider in Chromium connected to real Hardhat transactions",
    campaign: address, collectedEth: "10", trancheEth: "4", refundsEth: ["3.6", "2.4"],
    contractBalanceWei: "0", screenshots,
  }, null, 2));
  console.log("PASS browser scenario, wallet rejection, network check, on-chain history, SHAP and events");
} catch (error) {
  console.error(error.message);
  await page.screenshot({ path: folder + "/failed.png", timeout: 3500 }).catch(() => {});
  throw error;
} finally {
  await browser.close();
  rpc.destroy();
}
