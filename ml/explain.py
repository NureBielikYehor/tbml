"""Exact grouped interventional Shapley values against one fixed reference."""
from math import factorial

import numpy as np
import pandas as pd

from ml.features import FEATURES

GROUPS = {
    "budget": ("goal_log",),
    "duration": ("duration_days",),
    "launch_date": ("launch_month", "launch_weekday"),
    "category": ("category", "main_category"),
    "country": ("country",),
    "currency": ("currency",),
    "description": ("description",),
}


def explain(model, frame, reference):
    groups = list(GROUPS.items())
    count = len(groups)
    actual = frame.iloc[0].to_dict()
    samples = []
    for mask in range(1 << count):
        row = reference.copy()
        for index, (_, fields) in enumerate(groups):
            if mask & (1 << index):
                row.update({field: actual[field] for field in fields})
        samples.append(row)
    scores = model.predict_proba(pd.DataFrame(samples, columns=FEATURES))[:, 1]
    contributions = []
    for index, (name, _) in enumerate(groups):
        bit = 1 << index
        value = 0.
        for mask in range(1 << count):
            if not mask & bit:
                size = mask.bit_count()
                weight = factorial(size) * factorial(count - size - 1) / factorial(count)
                value += weight * (scores[mask | bit] - scores[mask])
        contributions.append({"feature": name, "probability_delta": float(value)})
    assert np.isclose(scores[0] + sum(row["probability_delta"] for row in contributions), scores[-1])
    return {
        "method": "exact_grouped_shapley_single_reference",
        "reference_probability": float(scores[0]),
        "features": sorted(contributions, key=lambda feature: -abs(feature["probability_delta"])),
    }
