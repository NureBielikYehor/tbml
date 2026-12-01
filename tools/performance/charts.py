"""Render performance measurements, with explicit units and scopes."""
import json
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd

OUT = Path("data/measurements/performance")
COLOR = "#315f4d"
plt.rcParams.update({"figure.figsize": (8, 4.2), "font.size": 11})


def read(name):
    return json.loads((OUT / f"{name}.json").read_text())


def save(name, title, x, y):
    plt.title(title)
    plt.xlabel(x)
    plt.ylabel(y)
    plt.tight_layout()
    plt.savefig(OUT / f"{name}.png", dpi=160)
    plt.close()


def quantiles(x):
    return {"median": float(np.median(x)), "p95": float(np.quantile(x, .95)), "n": len(x)}


def main():
    systems = read("systems")
    pairs = systems["pairs"]
    assert len(pairs) >= 5
    train = read("ml")
    transactions = [op for pair in pairs for op in pair["blockchain"]["rows"]]
    local = [row["ms"] for row in transactions]
    plt.hist(local, bins=17, color=COLOR)
    save("01-local", "Hardhat: від виклику до квитанції", "Мілісекунди", "Транзакцій")

    gas = pd.DataFrame(read("gas")["rows"]).groupby("count").gas.agg(["mean", "std"])
    plt.errorbar(gas.index, gas["mean"], yerr=gas["std"], marker="o", color=COLOR)
    save("02-gas", "Газ створення кампанії", "Етапів", "Газ, середнє ± SD")

    measurements = read("load")
    load = pd.DataFrame([{"users": x["users"], "throughput": sum(r["status"] == 200 for r in x["requests"])
                                             / (x["wallMs"] / 1000),
                         "p95": np.quantile([r["ms"] for r in x["requests"]], .95)}
                         for x in measurements["load"]])
    requests = pd.DataFrame([{"users": burst["users"], **request}
                             for burst in measurements["load"] for request in burst["requests"]])
    bursts = load.groupby("users").agg(["median", "min", "max"])
    for name, column, title, unit in [
        ("03-throughput", "throughput", "Пропускна здатність локального API", "Успішних запитів за секунду"),
        ("04-load-latency", "p95", "Затримка під одночасним навантаженням", "p95, мс"),
    ]:
        q = bursts[column]
        plt.errorbar(q.index, q["median"], yerr=[q["median"]-q["min"], q["max"]-q["median"]], marker="o", color=COLOR)
        save(name, title, "Одночасних користувачів", unit)

    evm = [sum(op["ms"] for op in p["blockchain"]["rows"]) for p in pairs]
    db = [sum(op["ms"] for op in p["central"]["rows"]) for p in pairs]
    prediction = [p["predictionMs"] for p in pairs]
    plt.boxplot([evm, db], tick_labels=["Hardhat / EVM", "SQLite"])
    plt.yscale("log")
    save("05-reference", "Два способи виконати однаковий сценарій", "Механізм фіксації", "Час операцій, мс (лог. шкала)")

    plt.bar(["Виконання EVM", "Інференс і пояснення", "Локальна зміна часу"],
            [np.median(evm), np.median(prediction), np.median([p["blockchain"]["simulatedClockMs"] for p in pairs])],
            color=["#315f4d", "#719181", "#b2c5ba"])
    plt.xticks(rotation=12)
    save("06-breakdown", "Час за компонентами локального стенда", "Компонент", "Медіана, мс")

    gains = pd.DataFrame(train["bootstrap"])
    plt.boxplot([gains.logistic_regression, gains.gradient_boosting], tick_labels=["Логістична", "Бустинг"])
    plt.axhline(0, color="gray")
    save("07-paired-bootstrap", "Парна різниця F1 проти базового методу", "Метод", "Δ F1 за місячного bootstrap")

    for name, key, group, metric, title, xlabel in [
        ("08-robustness", "robustness", "level", "f1", "Стійкість при втраті тексту і шумі бюджету", "Інтенсивність спотворення"),
        ("09-learning", "learning", "rows", "auc", "Якість за обсягом навчальної вибірки", "Навчальних кампаній"),
    ]:
        z = pd.DataFrame(train[key]).groupby(group)[metric].agg(["mean", "std"])
        plt.errorbar(z.index, z["mean"], yerr=z["std"], marker="o", color=COLOR)
        save(name, title, xlabel, ("F1 на test" if metric == "f1" else "ROC-AUC на validation") + ", середнє ± SD")

    scenario_gas = int(np.median([sum(op["gas"] for op in p["blockchain"]["rows"]) for p in pairs]))
    op_per_day = 1000
    operation = scenario_gas / len(pairs[0]["blockchain"]["rows"])
    # Explicit planning assumptions, not spot prices or a fee quote.
    assumptions = {"eth_usd": 2000, "days": 30, "operations_per_day": op_per_day,
                   "mainnet_gwei": 10, "l2_gwei": .1, "l2_data_fee_eth_per_tx": .00001}
    costs = {}
    for network, gas_price, overhead in [
        ("Mainnet", assumptions["mainnet_gwei"], 0),
        ("L2", assumptions["l2_gwei"], assumptions["l2_data_fee_eth_per_tx"]),
    ]:
        fee = operation * gas_price * 1e-9 + overhead
        costs[network] = {"eth_per_operation": fee, "usd_per_operation": fee * assumptions["eth_usd"],
                          "usd_per_month": fee * assumptions["eth_usd"] * op_per_day * assumptions["days"]}
    plt.bar(["Mainnet (припущення)", "L2 (припущення)", "SQLite (газ)"],
            [costs[n]["usd_per_operation"] for n in ["Mainnet", "L2"]] + [0], color=COLOR)
    save("10-cost", "Модель транзакційних витрат (без хостингу)", "Спосіб виконання", "USD за середню операцію")

    summary = {"local_confirmation_ms": quantiles(local), "blockchain_scenario_ms": quantiles(evm),
               "full_scenario_ms": quantiles([run + inference + pair["blockchain"]["simulatedClockMs"]
                                              for run, inference, pair in zip(evm, prediction, pairs)]),
               "sqlite_scenario_ms": quantiles(db), "prediction_explanation_ms": quantiles(prediction),
               "warm_prediction_ms": quantiles(train["warm_ms"]), "gas_by_stages": gas.to_dict(),
               "load_medians": {str(i): {k: float(v) for k, v in row.items()}
                                for i,row in load.groupby("users").median().to_dict("index").items()},
               "load_campaign_count": measurements["campaignCount"],
               "load_errors": int((requests.status != 200).sum()),
               "load_by_route_at_150": {route: quantiles(frame.ms)
                                        for route, frame in requests[requests.users == 150].groupby("route")},
               "scenario_gas": scenario_gas, "costs": costs, "cost_assumptions": assumptions,
               "split_verified": train["split_verified"]}
    if (OUT / "sepolia.json").exists():
        s = [x["firstToSecondConfirmationSeconds"] for x in read("sepolia")["samples"]]
        plt.hist(s, bins=np.arange(min(s)-2, max(s)+7, 4), color=COLOR)
        save("11-sepolia", "Sepolia: між першим і другим підтвердженням", "Секунди", "Транзакцій")
        summary["sepolia_inclusion_to_next_block_s"] = quantiles(s)
    live = OUT / "sepolia-latency.json"
    if live.exists():
        rows = read("sepolia-latency")["results"]
        if len(rows) >= 5:
            remote = [row["ms"] / 1000 for row in rows]
            matched = [row["ms"] / 1000 for row in transactions if row["operation"] == "create"]
            plt.boxplot([matched, remote], tick_labels=["Hardhat", "Sepolia"])
            plt.yscale("log")
            save("12-network-latency", "Підтвердження створення кампанії", "Мережа", "Секунди (лог. шкала)")
            summary["sepolia_create_confirmation_ms"] = quantiles([row["ms"] for row in rows])
            summary["local_create_confirmation_ms"] = quantiles([value * 1000 for value in matched])
    (OUT / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")


if __name__ == "__main__":
    main()
