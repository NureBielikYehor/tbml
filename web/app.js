import { Contract, BrowserProvider, JsonRpcProvider, formatEther, id, parseEther, ZeroAddress } from "/vendor/ethers.js";

const $ = selector => document.querySelector(selector);
const escape = value => String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const amount = value => {
  const [whole, fraction] = formatEther(value || "0").split(".");
  const decimal = fraction?.replace(/0+$/, "");
  return new Intl.NumberFormat("uk-UA").format(BigInt(whole)) + (decimal ? "," + decimal : "");
};
const states = ["Чернетка", "Збір коштів", "Виконання", "Голосування", "Завершено", "Повернення"];
let view = "all";
let config, campaigns = [], filter = "all", activeAddress, catalog, clock = 0, busy = false;
let campaignLimit = 50;
let detailSignature;
const rpc = new JsonRpcProvider(`${location.origin}/rpc`, undefined, { cacheTimeout: -1 });
let announcedWallet, wallet, walletAccount, walletAllowed = false;
window.addEventListener("eip6963:announceProvider", event => {
  if (event.detail?.info?.rdns === "io.metamask") announcedWallet = event.detail.provider;
});
window.dispatchEvent(new Event("eip6963:requestProvider"));

async function walletState() {
  const [chain, addresses] = await Promise.all([
    wallet.send("eth_chainId", []), wallet.send("eth_accounts", []),
  ]);
  walletAccount = addresses[0];
  walletAllowed = Number(chain) === config.chainId && !!walletAccount;
  $("#network").textContent = walletAllowed ? "● Local · 31337" : "Гаманець: потрібна мережа 31337";
  $("#connect-wallet").textContent = walletAllowed ? walletAccount.slice(0, 8) + "…" : "Перемкнути мережу";
  await refresh();
}
function walletError(error) {
  return [error, error.info?.error, error.info?.error?.data?.originalError, error.data?.originalError]
    .map(item => item?.code).find(code => [4001, 4902, -32002].includes(code));
}
async function connectWallet() {
  const injected = announcedWallet ?? window.ethereum?.providers?.find(item => item.isMetaMask) ?? window.ethereum;
  if (!injected) throw new Error("Встановіть браузерний гаманець, наприклад MetaMask.");
  if (!wallet) {
    wallet = new BrowserProvider(injected, "any");
    for (const event of ["accountsChanged", "chainChanged"]) injected.on(event, () => walletState().catch(e => toast(e.message)));
  }
  const request = (method, params = []) => injected.request({ method, params });
  await request("eth_requestAccounts");
  if (Number(await request("eth_chainId")) !== config.chainId) {
    const chainId = "0x" + config.chainId.toString(16);
    try { await request("wallet_switchEthereumChain", [{ chainId }]); }
    catch (error) {
      if (walletError(error) !== 4902) throw error;
      await request("wallet_addEthereumChain", [{ chainId, chainName: "StepFund Local",
        rpcUrls: [config.walletRpc], nativeCurrency: { name: "Test Ether", symbol: "ETH", decimals: 18 } }]);
      await request("wallet_switchEthereumChain", [{ chainId }]);
    }
  }
  $("#account").hidden = true;
  await walletState();
}

const featureLabels = {
  budget: "Бюджет", duration: "Тривалість", launch_date: "Дата запуску",
  category: "Категорія", country: "Країна", currency: "Валюта", description: "Опис",
};
const percent = probability => new Intl.NumberFormat("uk-UA", { style: "percent", maximumFractionDigits: 2 }).format(probability);
function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") return "{" + Object.keys(value).sort()
    .map(key => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
  return JSON.stringify(value);
}
async function verifiedContent(hash) {
  const body = await api("/api/content/" + hash);
  if (id(canonical(body)) !== hash) throw new Error("Дані не збігаються з хешем у блокчейні.");
  return body;
}
function proofLink(hash) {
  return '<a href="/api/transactions/' + escape(hash) + '" target="_blank" rel="noopener">' + escape(hash) + '</a>';
}
function showTransaction(message, hash) {
  const content = escape(message) + (hash ? " · " + proofLink(hash) : "");
  for (const selector of ["#transaction", "#detail-transaction"]) {
    $(selector).innerHTML = content;
    $(selector).hidden = false;
  }
}
async function openAudit(address, prediction, single) {
  $("#audit-title").textContent = single ? "Рішення моделі" : "Історія прогнозів";
  const target = $("#audit-content");
  target.textContent = "Читаємо записи блокчейну…";
  $("#audit-dialog").showModal();
  try {
    const item = new Contract(address, config.abi.Campaign, rpc);
    const registry = new Contract(config.registry, config.abi.PredictionRegistry, rpc);
    if (!await registry.campaigns(await item.getAddress())) throw new Error("Невідома кампанія");
    const history = (await registry.queryFilter(registry.filters.PredictionPublished(address), config.registryBlock ?? 0)).reverse();
    if (!single) {
      target.innerHTML = history.length ? history.map(event => {
        const { scoreBps, modelHash, inputHash, auditHash } = event.args;
        return `<section class="stage"><b>${percent(Number(scoreBps)/10000)} · блок ${event.blockNumber}</b>
          <div>Версія моделі: ${escape(modelHash)}</div><div>Хеш входу: ${escape(inputHash)}</div>
          <div>Хеш аудиту: ${escape(auditHash)}</div><div>${proofLink(event.transactionHash)}</div></section>`;
      }).join("") : "Записів про прогнози ще немає.";
      return;
    }
    const event = history.find(row => row.args.auditHash === prediction.auditHash);
    const audit = await verifiedContent(prediction.auditHash);
    if (!event || audit.inputHash !== event.args.inputHash || audit.modelHash !== event.args.modelHash ||
        Math.round(audit.probability * 10000) !== Number(event.args.scoreBps)) throw new Error("Рішення не збігається з реєстром.");
    const threshold = audit.metrics?.[audit.selected]?.validation?.threshold ?? 0.5;
    const positive = audit.probability >= threshold;
    const details = audit.explanation
      ? `<p>Базова оцінка для фіксованого прикладу: ${percent(audit.explanation.reference_probability)}.</p>
        <ul>${audit.explanation.features.map(row => `<li>${featureLabels[row.feature]}: ${row.probability_delta >= 0 ? "+" : ""}${(row.probability_delta*100).toFixed(2)} в. п.</li>`).join("")}</ul>`
      : "<p>Пояснення чинників для цього прогнозу недоступне.</p>";
    target.innerHTML = `<p><b>${positive ? "Прогноз: ціль буде досягнуто" : "Прогноз: ціль не буде досягнуто"}</b></p>
      <p>Оцінка успіху: ${percent(audit.probability)}. Оцінка обраного класу: ${percent(positive ? audit.probability : 1-audit.probability)}. Поріг: ${percent(threshold)}.</p>
      ${details}<p>Хеш пояснення перевірено. Транзакція: ${proofLink(event.transactionHash)}</p>`;
  } catch (error) { target.textContent = error.message; }
}

async function api(path, body) {
  const response = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  let value;
  try { value = await response.json(); }
  catch { throw new Error(`Сервіс повернув неочікувану відповідь (${response.status}). Спробуйте оновити сторінку.`); }
  if (!response.ok) throw new Error(response.status === 503
    ? "Оцінювання тимчасово недоступне. Спробуйте пізніше."
    : value.error || "Помилка запиту");
  return value;
}
function toast(message) {
  const node = $("#toast"), parent = document.querySelector("dialog[open]") || document.body;
  if (node.parentElement !== parent) parent.append(node);
  node.textContent = message; node.hidden = false; clearTimeout(toast.timer);
  toast.timer = setTimeout(() => node.hidden = true, 9000);
}
async function task(work) {
  if (busy) return;
  busy = true;
  $("#account").disabled = true;
  const buttons = [...document.querySelectorAll("button")]; buttons.forEach(button => button.disabled = true);
  try { return await work(); }
  catch (error) {
    const message = walletError(error) === 4001 || error.code === "ACTION_REJECTED" ? "Запит відхилено в гаманці."
      : error.shortMessage || error.message || "Операцію не виконано";
    toast(message);
  }
  finally { busy = false; $("#account").disabled = false; buttons.forEach(button => button.disabled = false); }
}
function account() { return wallet ? (walletAccount ?? ZeroAddress) : $("#account").value; }
async function signer() {
  if (!wallet) return rpc.getSigner(account());
  if (Number(await wallet.send("eth_chainId", [])) !== config.chainId || !walletAccount) {
    throw new Error("Підключіть гаманець до локальної мережі 31337.");
  }
  return wallet.getSigner(walletAccount);
}
async function campaign(address) { return new Contract(address, config.abi.Campaign, rpc); }
async function transact(contract, name, ...args) {
  let hash;
  showTransaction(wallet ? "Підтвердьте дію в гаманці" : "Надсилаємо транзакцію");
  try {
    const tx = await contract.connect(await signer())[name](...args);
    hash = tx.hash;
    showTransaction("Очікує підтвердження", hash);
    const receipt = await tx.wait();
    showTransaction("Транзакцію підтверджено", hash);
    return receipt;
  } catch (error) {
    showTransaction(error.code === "ACTION_REJECTED" ? "Дію відхилено в гаманці" : "Транзакція не завершилася", hash);
    throw error;
  }
}
async function refresh() {
  const result = await api("/api/campaigns");
  const loaded = [...result.campaigns];
  while (loaded.length < Math.min(result.count, campaignLimit)) {
    const page = await api(`/api/campaigns?offset=${loaded.length}`);
    if (!page.campaigns.length) break;
    loaded.push(...page.campaigns);
  }
  campaigns = loaded; clock = result.blockTime;
  $("#load-more").hidden = campaigns.length >= result.count;
  renderCards();
  if (activeAddress && $("#detail-dialog").open) await detail(activeAddress);
}
function renderCards() {
  const hints = {
    author: "Тут показано твої кампанії. Створи чернетку, відкрий збір або подай звіт за етап.",
    backer: "Тут показано кампанії інших авторів. Переглянь прогноз, зроби внесок або перевір доступні дії за своєю адресою.",
  };
  $("#view-context").textContent = hints[view] ?? "";
  $("#view-context").hidden = view === "all";
  const list = campaigns.filter(item => {
    const own = item.author.toLowerCase() === account().toLowerCase();
    return (view === "all" || (view === "author" ? own : !own && item.state !== 0)) &&
      (filter === "all" || filter === "active" && [2, 3].includes(item.state) || String(item.state) === filter);
  });
  $("#campaign-list").innerHTML = list.length ? list.map(item => `<button class="card" data-address="${item.address}">
    <div class="card-banner"><span class="category">${escape(item.metadata.main_category)}</span><span class="badge">${states[item.state]}</span></div>
    <div class="card-body"><h3>${escape(item.metadata.title)}</h3><p class="description">${escape(item.metadata.description)}</p>
    <div class="money"><b>${amount(item.total)} ETH</b><span>ціль ${amount(item.goal)} ETH</span></div>
    <progress value="${Number(item.total) / Number(item.goal)}" max="1"></progress><div class="card-foot"><span class="score">${item.prediction ? `Прогноз ${(item.prediction.scoreBps / 100).toFixed(1)}%` : "Очікує прогнозу"}</span><span>${item.milestones.length} етапи ↗</span></div></div></button>`).join("") :
    `<div class="empty">${campaigns.length ? "У цій категорії ще немає кампаній." : "Тут починається ваша перша кампанія.<br>Створіть її, отримайте прогноз і відкрийте збір."}</div>`;
  document.querySelectorAll("[data-address]").forEach(node => node.addEventListener("click", () => task(() => detail(node.dataset.address))));
}
async function detail(address, open = true) {
  if (activeAddress?.toLowerCase() !== address.toLowerCase()) $("#detail-transaction").hidden = true;
  activeAddress = address;
  const item = await api(`/api/campaigns/${address}`), c = await campaign(address);
  const own = item.author.toLowerCase() === account().toLowerCase();
  const contribution = await c.contributions(account());
  const claimed = await c.refundClaimed(account());
  const voted = item.state === 3 ? await c.hasVoted(item.currentMilestone, account()) : false;
  const prediction = item.prediction;
  const current = item.milestones[item.currentMilestone];
  const actions = [];
  const canWrite = !wallet || walletAllowed;
  if (item.state === 0) {
    actions.push(`<button class="quiet" data-action="score">Отримати прогноз моделі</button>`);
    if (own && prediction?.valid) actions.push(`<button class="primary" data-action="startFunding">Відкрити збір ↗</button>`);
    if (own) actions.push(`<button class="quiet" data-action="cancelDraft">Скасувати чернетку</button>`);
  }
  if (item.state === 1 && !own && clock < Number(item.fundingDeadline)) actions.push(`<form id="contribution-form"><label>Ваш внесок, ETH<input name="amount" type="number" min="0.000000000000000001" max="${formatEther(BigInt(item.goal) - BigInt(item.total))}" step="any" value="${formatEther((BigInt(item.goal) - BigInt(item.total) + 1n) / 2n)}" required></label><button class="primary" type="submit">Підтримати кампанію ↗</button></form>`);
  if (item.state === 1 && clock >= Number(item.fundingDeadline)) actions.push(`<button class="quiet" data-action="finalizeFunding">Закрити збір та відкрити повернення</button>`);
  if (item.state === 2 && own && clock < Number(item.submissionDeadline)) actions.push(`<form id="report-form"><label>Звіт за етап<textarea name="body" required minlength="10" rows="4" placeholder="Що виконано? Додайте результати, посилання та пояснення для вкладників."></textarea></label><button class="primary" type="submit">Подати звіт на голосування ↗</button></form>`);
  if (item.state === 2 && clock >= Number(item.submissionDeadline)) actions.push(`<button class="quiet" data-action="expireSubmission">Строк звіту минув — відкрити повернення</button>`);
  if (item.state === 3) {
    if (contribution > 0n && !voted && clock < Number(current.voteDeadline)) actions.push(`<button class="primary" data-vote="true">Схвалити етап</button><button class="danger" data-vote="false">Відхилити етап</button>`);
    if (clock >= Number(current.voteDeadline)) actions.push(`<button class="primary" data-action="finalizeMilestone">Підбити підсумки голосування</button>`);
    else actions.push(`<p class="hint">Голосування ще триває. Після завершення строку з’явиться кнопка підбиття підсумків.</p>`);
    if (voted) actions.push(`<p class="hint">Ваш голос уже зараховано. Вага: ${amount(contribution.toString())} ETH.</p>`);
  }
  if (own && BigInt(item.authorCredit) > 0n) actions.push(`<button class="primary" data-action="withdrawPayout">Отримати схвалений транш: ${amount(item.authorCredit)} ETH</button>`);
  if (item.state === 5 && contribution > 0n && !claimed) actions.push(`<button class="primary" data-action="claimRefund">Забрати повернення: ${amount((await c.refundable(account())).toString())} ETH</button>`);
  if (claimed) actions.push(`<p class="hint">Повернення за вашим внеском уже отримано.</p>`);
  if (!open && (activeAddress !== address || !$("#detail-dialog").open || busy || document.activeElement?.closest("form"))) return;
  const signature = JSON.stringify({
    item: { ...item, blockNumber: undefined, blockHash: undefined },
    account: account(), contribution: contribution.toString(), claimed, voted,
    fundingEnded: clock >= Number(item.fundingDeadline),
    submissionEnded: clock >= Number(item.submissionDeadline),
    votingEnded: current ? clock >= Number(current.voteDeadline) : false,
  });
  if (!open && signature === detailSignature) return;
  detailSignature = signature;
  $("#detail").innerHTML = `<span class="badge">${states[item.state]}</span><h2 class="detail-title">${escape(item.metadata.title)}</h2><p class="detail-description">${escape(item.metadata.description)}</p>
    <div class="detail-metrics"><div><small>Зібрано / ціль</small><b>${amount(item.total)} / ${amount(item.goal)} ETH</b></div><div><small>Прогноз збору</small><b>${prediction ? (prediction.scoreBps / 100).toFixed(1) + "%" : "Ще немає"}</b></div><div><small>Ваш внесок</small><b>${amount(contribution.toString())} ETH</b></div></div>
    <p class="hint" id="funds-summary">Зібрано за весь час: <b>${amount(item.total)} ETH</b>. Баланс контракту: <b>${amount(item.balance)} ETH</b>.<br>Виплачено автору: <b>${amount((BigInt(item.released) - BigInt(item.authorCredit)).toString())} ETH</b> · Очікує отримання автором: <b>${amount(item.authorCredit)} ETH</b> · Повернуто вкладникам: <b>${amount(item.refunded)} ETH</b>.</p>
    <p class="hint">Голоси зважені за внесками. Кворум — 50% зібраної суми, схвалення — більше голосів «за», ніж «проти». Нічия або відсутність кворуму відкриває повернення.</p>
    ${item.state === 3 ? `<p class="hint" id="quorum-status">Участь у голосуванні: ${amount((BigInt(current.yesWeight) + BigInt(current.noWeight)).toString())} із ${amount(item.total)} ETH. ${2n * (BigInt(current.yesWeight) + BigInt(current.noWeight)) >= BigInt(item.total) ? "Кворум досягнуто." : "Кворуму ще немає: потрібно щонайменше 50% ваги внесків."} Голос дозволяє виплату лише ${amount(current.amount)} ETH за цей етап; нового внеску немає.</p>` : ""}
    ${item.milestones.map((m, i) => `<section class="stage"><h4>${i + 1}. ${escape(item.metadata.milestoneTitles?.[i] || "Етап")} · ${amount(m.amount)} ETH</h4><p>${["Очікує звіту", "Голосування", "Схвалено", "Відхилено"][m.status]}${m.status === 1 ? ` · за ${amount(m.yesWeight)} / проти ${amount(m.noWeight)} ETH · до ${new Date(Number(m.voteDeadline) * 1000).toLocaleString("uk-UA")}` : ""}</p>${m.reportHash !== "0x" + "0".repeat(64) ? `<button class="quiet" data-report="${m.reportHash}">Прочитати звіт</button><div class="report-text" id="report-${i}"></div>` : ""}</section>`).join("")}
    ${prediction ? '<button class="quiet" id="model-decision">Рішення моделі</button>' : ""}
    <button class="quiet" id="decision-history">Історія прогнозів</button>
    <button class="quiet" id="verify-metadata">Перевірити дані кампанії</button>
    <div class="actions">${canWrite ? actions.join("") : '<p>Перемкніть гаманець на локальну мережу.</p>'}</div><div class="audit" data-campaign="${escape(address)}">Автор: ${escape(item.author)}<br>Контракт: ${escape(address)}<br><a href="/api/content/${item.metadataHash}" target="_blank" rel="noopener">Незмінні вхідні дані та параметри</a>${prediction ? `<br>Модель: ${escape(prediction.modelHash)}<br><a href="/api/content/${prediction.auditHash}" target="_blank" rel="noopener">Аудит прогнозу</a>` : ""}</div>`;
  if (open && !$("#detail-dialog").open) $("#detail-dialog").showModal();
  $("#model-decision")?.addEventListener("click", () => openAudit(address, prediction, true));
  $("#decision-history").addEventListener("click", () => openAudit(address, prediction, false));
  $("#verify-metadata").addEventListener("click", () => task(async () => {
    await verifiedContent(await c.metadataHash());
    toast("Цілісність даних кампанії підтверджено.");
  }));
  document.querySelectorAll("[data-action]").forEach(button => button.addEventListener("click", () => task(async () => {
    const action = button.dataset.action;
    if (action === "score") { toast("Обчислення прогнозу та запис у реєстр…"); const result = await api(`/api/campaigns/${address}/score`, {}); showTransaction("Прогноз записано в блокчейн", result.transactionHash); }
    else await transact(c, action, ...(["withdrawPayout", "claimRefund"].includes(action) ? [account()] : []));
    await refresh();
  })));
  document.querySelectorAll("[data-vote]").forEach(button => button.addEventListener("click", () => task(async () => { await transact(c, "vote", button.dataset.vote === "true"); await refresh(); })));
  document.querySelectorAll("[data-report]").forEach(button => button.addEventListener("click", () => task(async () => { const value = await verifiedContent(button.dataset.report); button.nextElementSibling.textContent = value.body; })));
  $("#contribution-form")?.addEventListener("submit", event => { event.preventDefault(); task(async () => { const value = new FormData(event.target).get("amount"); await transact(c, "contribute", { value: parseEther(value) }); await refresh(); }); });
  $("#report-form")?.addEventListener("submit", event => { event.preventDefault(); task(async () => { const report = await api("/api/reports", { body: new FormData(event.target).get("body") }); await transact(c, "submitReport", report.hash); await refresh(); }); });
}

$("#connect-wallet").addEventListener("click", () => task(connectWallet));
$("#open-create").addEventListener("click", () => $("#create-dialog").showModal());
document.querySelectorAll("[data-close]").forEach(button => button.addEventListener("click", () => { $(`#${button.dataset.close}`).close(); if (button.dataset.close === "detail-dialog") activeAddress = null; }));
$("#detail-dialog").addEventListener("close", () => activeAddress = null);
$("#refresh").addEventListener("click", () => task(refresh));
$("#load-more").addEventListener("click", () => task(async () => { campaignLimit += 50; await refresh(); }));
$("#account").addEventListener("change", () => task(refresh));
$("#role-view").addEventListener("click", event => {
  const button = event.target.closest("[data-view]");
  if (!button) return;
  view = button.dataset.view;
  for (const option of $("#role-view").querySelectorAll("button"))
    option.classList.toggle("active", option === button);
  renderCards();
});
$("#filters").addEventListener("click", event => { const button = event.target.closest("[data-filter]"); if (!button) return; filter = button.dataset.filter; document.querySelectorAll("[data-filter]").forEach(node => node.classList.toggle("active", node === button)); renderCards(); });
$("#create-form").addEventListener("submit", event => {
  event.preventDefault(); task(async () => {
    const values = Object.fromEntries(new FormData(event.target));
    const selectedCategory = catalog.categories.find(item => JSON.stringify([item.main_category, item.category]) === values.category);
    if (!selectedCategory) throw new Error("Оберіть категорію кампанії зі списку.");
    const saved = await api("/api/metadata", { ...values, category: selectedCategory.category, main_category: selectedCategory.main_category,
      votingDuration: Number(values.votingMinutes) * 60,
      milestoneBps: [Number(values.firstPercent) * 100, 10000 - Number(values.firstPercent) * 100],
      milestoneTitles: [values.firstTitle, values.secondTitle] });
    const f = new Contract(config.factory, config.abi.CampaignFactory, rpc);
    const m = saved.metadata;
    const receipt = await transact(f, "createCampaign", saved.hash, m.goalWei, m.fundingDeadline, m.votingDuration, m.submissionWindow, m.milestoneBps);
    $("#create-dialog").close(); await refresh();
    const creation = receipt.logs.find(log => log.address.toLowerCase() === config.factory.toLowerCase());
    await detail(f.interface.parseLog(creation).args.campaign);
    showTransaction("Транзакцію підтверджено", receipt.hash);
  });
});
async function init() {
  config = await api("/api/config"); clock = config.blockTime;
  $("#connect-wallet").disabled = false;
  const labels = ["Автор", "Вкладник A", "Вкладник B"];
  $("#account").innerHTML = config.accounts.slice(1, 4).map((address, index) => `<option value="${address}" ${index === 0 ? "selected" : ""}>${labels[index]} · ${address.slice(0, 6)}…</option>`).join("");
  $("#network").textContent = "● Local · 31337";
  catalog = await api("/api/catalog");
  $("#category").innerHTML = catalog.categories.map(item => `<option value="${escape(JSON.stringify([item.main_category, item.category]))}">${escape(item.main_category)} / ${escape(item.category)}</option>`).join("");
  for (const [selector, key, selected] of [["#currency", "currencies", "USD"], ["#country", "countries", "US"]]) {
    $(selector).innerHTML = catalog[key].map(value => `<option ${value === selected ? "selected" : ""}>${escape(value)}</option>`).join("");
  }
  async function modelStatus(attempt = 0) {
    try {
      await api("/api/model");
      $("#model-status").textContent = "Модель готова до оцінки кампаній. Прогноз збору бюджету не гарантує виконання проєкту.";
    } catch {
      $("#model-status").textContent = "Оцінювання тимчасово недоступне. Чернетку можна зберегти й повернутися до прогнозу пізніше.";
      if (attempt < 20) setTimeout(() => modelStatus(attempt + 1), 1000);
    }
  }
  modelStatus();
  await refresh();
  void startNotifications().catch(error => console.warn(error.message));
}
init().catch(error => { $("#campaign-list").textContent = "Не вдалося завантажити кампанії. Спробуйте оновити сторінку."; toast(error.message); });

let updatingDetails = false;
setInterval(async () => {
  if (busy || updatingDetails || !activeAddress || !$("#detail-dialog").open || $("#audit-dialog").open || document.activeElement?.closest("form")) return;
  updatingDetails = true;
  try {
    const address = activeAddress;
    clock = (await rpc.getBlock("latest")).timestamp;
    if (activeAddress === address && $("#detail-dialog").open) await detail(address, false);
  } catch (error) { console.warn(error.shortMessage || error.message); }
  finally { updatingDetails = false; }
}, 3000);

async function startNotifications() {
  const labels = {
    PredictionPublished: "Опубліковано прогноз", FundingStarted: "Відкрито збір",
    GoalReached: "Кампанія досягла цілі", ReportSubmitted: "Подано звіт за етап",
    MilestoneFinalized: "Підбито підсумки голосування", PayoutWithdrawn: "Виплачено транш",
    RefundsOpened: "Відкрито повернення", RefundClaimed: "Повернення виплачено",
  };
  const registry = new Contract(config.registry, config.abi.PredictionRegistry, rpc);
  const campaignEvents = new Contract(ZeroAddress, config.abi.Campaign, rpc).interface;
  const rows = $("#notifications");
  let from = (await rpc.getBlockNumber()) + 1;
  async function poll() {
    try {
      const end = await rpc.getBlockNumber();
      if (end < from) return;
      const addresses = [config.registry, ...campaigns.map(item => item.address)];
      const logs = await rpc.getLogs({ address: addresses, fromBlock: from, toBlock: end });
      for (const log of logs) {
        const isRegistry = log.address.toLowerCase() === config.registry.toLowerCase();
        const event = (isRegistry ? registry.interface : campaignEvents).parseLog(log);
        if (!labels[event?.name]) continue;
        const campaignAddress = isRegistry ? event.args.campaign : log.address;
        const entry = document.createElement("li");
        const name = campaigns.find(item => item.address.toLowerCase() === campaignAddress.toLowerCase())?.metadata.title;
        entry.innerHTML = escape(labels[event.name] + (name ? " · " + name : "")) + " · " + proofLink(log.transactionHash);
        rows.prepend(entry);
      }
      while (rows.children.length > 12) rows.lastElementChild.remove();
      from = end + 1;
    } catch (error) {
      console.warn("Notifications:", error.shortMessage || error.message);
    } finally {
      setTimeout(poll, 1500);
    }
  }
  void poll();
}
