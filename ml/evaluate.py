"""Generate the model evaluation from the fixed split and the saved model bundle."""
import json
from pathlib import Path

import joblib
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from sklearn.base import clone
from sklearn.inspection import permutation_importance
from sklearn.metrics import ConfusionMatrixDisplay, f1_score, precision_recall_curve, roc_auc_score, roc_curve

from ml.features import FEATURES, load_campaigns, temporal_split, training_features
from ml.train import SEED, metrics, models, sha256

ROOT = Path(__file__).resolve().parents[1]
NAMES = dict(baseline="Частка за категорією", logistic_regression="Логістична регресія", gradient_boosting="Градієнтний бустинг")


def main():
    output = ROOT / "data/measurements/model/evaluation"
    output.mkdir(parents=True, exist_ok=True)
    manifest = json.loads((ROOT / "models/manifest.json").read_text())
    bundle_path = ROOT / "models/bundle.joblib"
    data_file = ROOT / "data/raw/ks-projects-201801.csv"
    text_file = ROOT / "data/raw/descriptions.csv"
    assert sha256(bundle_path) == manifest["model_sha256"]
    assert sha256(data_file) == manifest["dataset_sha256"]
    assert sha256(text_file) == manifest["description_sha256"]
    bundle = joblib.load(bundle_path)
    selected = bundle["selected"]
    table = pd.read_csv(ROOT / "data/processed/test-predictions.csv", dtype={"id": str})
    data, _ = load_campaigns(data_file, text_file)
    parts, _ = temporal_split(data[data.description.str.strip().ne("")].reset_index(drop=True))
    assert list(parts["test"].ID) == list(table.id)
    X = {name: training_features(frame) for name, frame in parts.items()}
    y = {name: frame.state.eq("successful").to_numpy() for name, frame in parts.items()}
    score = table[selected].to_numpy()
    predicted = score >= bundle["thresholds"][selected]
    stats = {}

    def save(name, title, xlabel, ylabel):
        plt.title(title)
        plt.xlabel(xlabel)
        plt.ylabel(ylabel)
        plt.tight_layout()
        plt.savefig(output / (name + ".png"), dpi=160)
        plt.close()

    # Train on progressively larger chronological prefixes. All points use validation.
    progress = []
    for fraction in (.15, .35, .6, 1.):
        count = int(fraction * len(X["train"]))
        candidate = clone(bundle["models"][selected]).fit(X["train"].iloc[:count], y["train"][:count])
        auc = roc_auc_score(y["validation"], candidate.predict_proba(X["validation"])[:, 1])
        progress.append([count, float(auc)])
    plt.plot(*np.asarray(progress).T, marker="o")
    save("01-learning", "Крива навчання", "Кількість навчальних кампаній", "ROC-AUC на validation")
    stats["learning"] = progress

    ConfusionMatrixDisplay.from_predictions(y["test"], predicted, display_labels=["Невдача", "Успіх"], colorbar=False, cmap="Greens")
    save("02-confusion", NAMES[selected], "Прогнозований клас", "Фактичний клас")

    for name in NAMES:
        x, z, _ = roc_curve(y["test"], table[name])
        plt.plot(x, z, label=NAMES[name])
    plt.plot([0, 1], [0, 1], "--", color="gray")
    plt.legend()
    save("03-roc", "ROC на тестовій вибірці", "Частка хибних спрацювань", "Частка виявлених успіхів")

    for name in NAMES:
        precision, recall, _ = precision_recall_curve(y["test"], table[name])
        plt.plot(recall, precision, label=NAMES[name])
    plt.axhline(y["test"].mean(), ls="--", color="gray")
    plt.legend()
    save("04-pr", "Precision–recall на тестовій вибірці", "Recall", "Precision")

    # Shuffle raw inputs, rerunning the complete fitted pipeline each time.
    perm = permutation_importance(bundle["models"][selected], X["test"], y["test"], scoring="roc_auc",
                                  n_repeats=5, random_state=SEED, max_samples=3000)
    order = np.argsort(perm.importances_mean)
    plt.barh(np.asarray(FEATURES)[order], perm.importances_mean[order], xerr=perm.importances_std[order])
    save("05-importance", "Важливість ознак", "Зниження ROC-AUC", "Перемішана ознака")
    stats["importance"] = {name: dict(mean=float(mean), sd=float(sd))
                           for name, mean, sd in zip(FEATURES, perm.importances_mean, perm.importances_std)}

    rng = np.random.default_rng(SEED)
    intervals = {}
    truth = y["test"]
    samples = rng.integers(len(truth), size=(500, len(truth)), dtype=np.int32)
    for name in NAMES:
        labels = table[name].to_numpy() >= bundle["thresholds"][name]
        tp = (labels & truth)[samples].sum(axis=1)
        denom = labels[samples].sum(axis=1) + truth[samples].sum(axis=1)
        intervals[name] = np.quantile(2 * tp / np.maximum(1, denom), [.025, .975]).tolist()
    values = [manifest["evaluation"][name]["test"]["f1"] for name in NAMES]
    errors = [[max(0, value - intervals[name][0]) for name, value in zip(NAMES, values)],
              [max(0, intervals[name][1] - value) for name, value in zip(NAMES, values)]]
    plt.bar(list(NAMES.values()), values, yerr=errors, capsize=5)
    plt.ylim(0, 1)
    save("06-comparison", "Порівняння моделей і 95% bootstrap-інтервали", "Модель", "F1 на test")
    stats["f1_iid_bootstrap_95"] = intervals

    rows = manifest["hyperparameter_trials"]["logistic_regression"]
    plt.plot([r["parameters"]["classifier__C"] for r in rows], [r["validation_roc_auc"] for r in rows], marker="o")
    plt.xscale("log")
    save("07-hyperparameter", "Вплив регуляризації логістичної регресії", "Коефіцієнт C", "ROC-AUC на validation")

    errors_by_row = pd.DataFrame({"category": X["test"].main_category.to_numpy(),
                                  "error": predicted != truth, "budget": X["test"].goal_log.to_numpy()})
    group = errors_by_row.groupby("category").error.agg(["mean", "size"]).query("size >= 100").sort_values("mean")
    plt.barh(group.index, group["mean"])
    save("08-errors-category", "Помилки за головною категорією", "Частка помилок", "Категорія, щонайменше 100 кампаній")
    slices = errors_by_row.groupby(pd.qcut(errors_by_row.budget, 5, duplicates="drop"), observed=True).error.agg(["mean", "size"])
    plt.bar(range(1, len(slices)+1), slices["mean"])
    plt.xticks(range(1, len(slices)+1))
    save("09-errors-budget", "Помилки за квінтилем бюджету", "Квінтиль бюджету у вихідній валюті", "Частка помилок")
    stats["error_slices"] = {"category": group.reset_index().to_dict("records"),
                             "budget": slices.reset_index(drop=True).to_dict("records")}

    numeric = models(False)["logistic_regression"].fit(X["train"], y["train"])
    v = numeric.predict_proba(X["validation"])[:, 1]
    threshold = max(np.linspace(.1, .9, 81), key=lambda t: f1_score(y["validation"], v >= t))
    stats["without_text"] = metrics(truth, numeric.predict_proba(X["test"])[:, 1], threshold)
    lowest, highest = group.index[0], group.index[-1]
    captions = [
        f"ROC-AUC на validation змінився з {progress[0][1]:.3f} до {progress[-1][1]:.3f}. "
        "Хронологічні префікси відрізняються також за періодом і складом кампаній.",
        f"Матриця показує {manifest['evaluation'][selected]['test']['confusion_matrix'][0][1]} хибних спрацювань "
        f"і {manifest['evaluation'][selected]['test']['confusion_matrix'][1][0]} пропущених успіхів за порогом з validation.",
        "ROC відображає співвідношення чутливості та частки хибних спрацювань. "
        "На цьому тесті обрана модель має вищу площу під кривою, ніж baseline.",
        "Крива показує обмін між precision і recall. Горизонтальна лінія показує частку успішних у тестовій вибірці.",
        "Найбільше падіння ROC-AUC спричиняє перемішування категорії. Взаємопов’язані ознаки можуть компенсувати одна одну.",
        "Відрізки показують 95% bootstrap-інтервали F1 за припущення незалежності кампаній. "
        "Інтервали не враховують перенесення моделі на іншу платформу.",
        "Регуляризацію підбирали лише за validation. У цій сітці найбільше ROC-AUC отримано при C = 1.",
        f"Серед категорій із 100 і більше кампаніями частка помилок становить від "
        f"{group.loc[lowest, 'mean']:.1%} ({lowest}) до {group.loc[highest, 'mean']:.1%} ({highest}). "
        "Графік показує групи для подальшого аналізу.",
        f"Найбільша частка помилок зафіксована у квінтилі {int(np.argmax(slices['mean'])) + 1}. "
        "Суми у вихідних валютах змішані, тому цей зріз не порівнює зіставні доларові бюджети.",
    ]
    (output / "figure-notes.md").write_text("\n".join(
        f"{index}. {caption}" for index, caption in enumerate(captions, 1)) + "\n")
    stats["bundle_sha256"] = manifest["model_sha256"]
    stats["notes"] = ["Bootstrap assumes independent campaign rows.", "Budget bins use original currencies.",
                      "Retrospective text comes from a later snapshot. Numeric comparison uses the same cohort.",
                      "Error slices show associations, not causes."]
    (output / "evaluation.json").write_text(json.dumps(stats, indent=2, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
