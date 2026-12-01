import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { preflight } from "./preflight.mjs";

function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.error || result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed`, { cause: result.error });
}
const python = process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python";
if (!fs.existsSync(python)) {
  const candidates = [process.env.PYTHON, "python3.12", "python3.13", "python3.11", "python3"].filter(Boolean);
  const base = candidates.find(command => spawnSync(command, ["-c",
    "import sys; sys.exit(0 if (3,11) <= sys.version_info[:2] < (3,14) else 1)"], { stdio: "ignore" }).status === 0);
  if (!base) throw new Error("Install Python 3.12, or set PYTHON to your Python 3.11–3.13 executable, then rerun npm run setup.");
  run(base, ["-m", "venv", ".venv"]);
}
run(python, ["-m", "pip", "install", "-r", "requirements.lock"]);
for (const [file, script] of [["ks-projects-201801.csv", "fetch_campaigns"], ["descriptions.csv", "fetch_descriptions"]]) {
  if (!fs.existsSync(`data/raw/${file}`)) run(python, [`scripts/data/${script}.py`]);
}
const env = { ...process.env, OMP_NUM_THREADS: "2", OPENBLAS_NUM_THREADS: "2" };
process.env.PYTHON = python;
let ready = false;
try { preflight(); ready = true; } catch { /* Rebuild missing, damaged or incompatible artifacts from the source data. */ }
if (!ready) {
  const result = spawnSync(python, ["-m", "ml.train"], { stdio: "inherit", env });
  if (result.status !== 0) throw new Error("Model training failed; see the output above.");
}
run(python, ["scripts/data/audit_campaigns.py"]);
run(python, ["scripts/data/build_catalog.py"]);
preflight();
console.log("Setup complete. Start the website with npm run dev.");
