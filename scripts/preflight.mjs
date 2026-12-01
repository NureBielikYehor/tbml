import fs from "node:fs";
import { spawnSync } from "node:child_process";

export function preflight() {
  const python = process.env.PYTHON || (process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python");
  if (!fs.existsSync("models/bundle.joblib") || !fs.existsSync("models/manifest.json")) {
    throw new Error("The real ML model is missing. Run npm run setup once before npm run dev.");
  }
  const check = spawnSync(python, ["-c", "import hashlib,json,pathlib,joblib; from ml.features import inference_features; p=pathlib.Path('models/bundle.joblib'); m=json.loads(pathlib.Path('models/manifest.json').read_text()); assert hashlib.file_digest(p.open('rb'),'sha256').hexdigest()==m['model_sha256'], 'Model hash mismatch'; b=joblib.load(p); assert b['selected'] in b['models']"], { encoding: "utf8" });
  if (check.error || check.status !== 0) {
    throw new Error(`ML environment is not ready (${python}). Run npm run setup.\n${check.stderr || check.error?.message || ""}`);
  }
  return python;
}
