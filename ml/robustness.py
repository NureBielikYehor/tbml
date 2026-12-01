"""Paired model evaluation, controlled prediction perturbations, and learning curves."""
import hashlib
import json
from pathlib import Path
from time import perf_counter

import joblib
import numpy as np
from sklearn.base import clone
from sklearn.metrics import f1_score, roc_auc_score

from ml.features import load_campaigns, temporal_split, training_features

ROOT = Path(__file__).resolve().parents[1]


def main():
    out = ROOT / "data/measurements/performance"
    out.mkdir(parents=True, exist_ok=True)
    main_artifact = ROOT / "models/bundle.joblib"
    alternative = ROOT / "models/gradient_boosting.joblib"
    manifest = json.loads((ROOT / "models/manifest.json").read_text())
    digest = lambda path: hashlib.sha256(path.read_bytes()).hexdigest()
    assert digest(main_artifact) == manifest["model_sha256"]
    source = ROOT / "data/raw/ks-projects-201801.csv"
    descriptions = ROOT / "data/raw/descriptions.csv"
    assert digest(source) == manifest["dataset_sha256"]
    assert digest(descriptions) == manifest["description_sha256"]
    bundle = joblib.load(main_artifact)
    candidate = joblib.load(alternative)
    data, _ = load_campaigns(source, descriptions)
    data = data[data.description.str.strip().ne("")].reset_index(drop=True)
    parts, split = temporal_split(data)
    x = {k: training_features(v) for k, v in parts.items()}
    y = {k: v.state.eq("successful").to_numpy() for k, v in parts.items()}
    selected = bundle["selected"]
    estimator = bundle["models"][selected]
    threshold = bundle["thresholds"][selected]
    truth = y["test"]
    scores = {name: model.predict_proba(x["test"])[:, 1] for name, model in bundle["models"].items()}
    alternative_scores = candidate.predict_proba(x["test"])[:, 1]
    assert np.allclose(scores["gradient_boosting"], alternative_scores)
    labels = {name: probability >= bundle["thresholds"][name] for name, probability in scores.items()}
    fixed = {name: {"f1": f1_score(truth, prediction), "auc": roc_auc_score(truth, scores[name])}
             for name, prediction in labels.items()}
    # Resample launch months as blocks to retain within-month dependence.
    months = parts["test"].launched.dt.strftime("%Y-%m").to_numpy()
    groups = [np.flatnonzero(months == month) for month in np.unique(months)]
    rng = np.random.default_rng(42)
    bootstrap = []
    for _ in range(500):
        indices = np.concatenate([groups[i] for i in rng.integers(len(groups), size=len(groups))])
        f1 = {name: f1_score(truth[indices], prediction[indices]) for name, prediction in labels.items()}
        bootstrap.append({name: score - f1["baseline"] for name, score in f1.items() if name != "baseline"})
    intervals = {name: np.quantile([row[name] for row in bootstrap], [.025, .975]).tolist()
                 for name in fixed if name != "baseline"}
    robustness = []
    for seed in range(42, 47):
        generator = np.random.default_rng(seed)
        budget_noise = generator.normal(size=len(truth))
        text_missing = generator.random(len(truth))
        for level in [0, .1, .3, .5]:
            modified = x["test"].copy()
            modified["goal_log"] = np.maximum(0, modified.goal_log + level * budget_noise)
            modified.loc[text_missing < level, "description"] = ""
            probability = estimator.predict_proba(modified)[:, 1]
            robustness.append(dict(seed=seed, level=level, f1=f1_score(truth, probability >= threshold),
                                   auc=roc_auc_score(truth, probability)))
    # Repeat with different training-subset seeds. Validation remains fixed and
    # every training record predates it. This analysis does not retune the final model.
    learning = []
    for fraction in [.15, .35, .6, 1.]:
        for seed in range(42, 47):
            size = int(len(x["train"]) * fraction)
            sample = np.sort(np.random.default_rng(seed).choice(len(x["train"]), size=size, replace=False))
            subset = clone(estimator).fit(x["train"].iloc[sample], y["train"][sample])
            probability = subset.predict_proba(x["validation"])[:, 1]
            learning.append(dict(fraction=fraction, seed=seed, rows=size,
                                 auc=roc_auc_score(y["validation"], probability)))
            print("Learning", fraction, seed, flush=True)
    probe = x["test"].iloc[[0]]
    estimator.predict_proba(probe)
    warm = []
    for _ in range(50):
        start = perf_counter()
        estimator.predict_proba(probe)
        warm.append((perf_counter() - start) * 1000)
    (out / "ml.json").write_text(json.dumps({
        "fixed": fixed, "paired_month_bootstrap_f1_gain": intervals, "bootstrap": bootstrap,
        "month_blocks": len(groups), "robustness": robustness, "learning": learning, "warm_ms": warm,
        "split": split, "split_verified": (
            all(set(parts[a].ID).isdisjoint(parts[b].ID) for a,b in
                [("train","validation"),("train","test"),("validation","test")])
            and parts["train"].deadline.max() < parts["validation"].launched.min()
            and parts["validation"].deadline.max() < parts["test"].launched.min()
        ),
        "versions": {selected: "0x" + digest(main_artifact), "gradient_boosting": "0x" + digest(alternative)},
        "limitations": ["Fixed historical test, retrospective text, month-block resampling does not establish transfer.",
                        "At level zero deterministic repeated results are identical."],
    }, indent=2, default=lambda value: value.item()) + "\n")


if __name__ == "__main__":
    main()
