"""Build the site's category catalog without rewriting the tracked EDA notebook."""
import json
from pathlib import Path
import pandas as pd

ROOT = Path(__file__).resolve().parents[2]

def main():
    raw = pd.read_csv(ROOT / 'data/raw/ks-projects-201801.csv',
                      usecols=['category', 'main_category', 'currency', 'country'])
    catalog = {
        'categories': raw[['category', 'main_category']].dropna().drop_duplicates()
                         .sort_values(['main_category', 'category']).to_dict('records'),
        'currencies': sorted(raw.currency.dropna().unique().tolist()),
        'countries': sorted(v for v in raw.country.dropna().unique() if len(v) == 2 and v.isalpha()),
    }
    output = ROOT / 'data/processed/catalog.json'
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(catalog, ensure_ascii=False, indent=2) + '\n')
    print(f'Catalog ready: {len(catalog["categories"])} categories')

if __name__ == '__main__':
    main()
