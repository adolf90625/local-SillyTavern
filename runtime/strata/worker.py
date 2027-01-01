"""One isolated, offline Strata worker. Run through manage.ps1 on Windows."""
import _thread
import json
import os
from pathlib import Path
import re
import sys
import threading
import time

ROOT = Path(__file__).resolve().parents[2]
CATALOG = ROOT / "extensions/local-profile-switch/routes.json"
SHAPES = {8095: ("q4_lite", "strata-q4-lite", "strata.exe"),
          8098: ("glimmer", "strata-glimmer", "strata-glimmer.exe")}


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def local(name, folder=False):
    raw = os.environ.get(name, "")
    path = Path(raw)
    if not path.is_absolute() or not (path.is_dir() if folder else path.is_file()):
        raise ValueError("Missing local " + name)
    return path.resolve()


def engine(home, shape, preference):
    family, component, name = shape
    base = (home / "components/shapes" / family / "engine").resolve(strict=True)
    if preference == "active":
        from strata_control import shape_engine
        exe = Path(shape_engine.find(family).exe)
    elif re.fullmatch(r"\d+\.\d+\.\d+", preference):
        choices = list(base.glob(preference + "-windows-x86_64-cuda-*/" + name))
        if len(choices) != 1:
            raise ValueError("Need exactly one installed CUDA version")
        exe = choices[0]
    else:
        raise ValueError("Expected active or a numeric engine version")
    exe = exe.resolve(strict=True)
    if not exe.is_file() or exe.parent.parent != base or exe.name != name:
        raise ValueError("Unexpected engine location")
    manifest = read(exe.with_name("engine-component.json"))
    version = manifest["version"]
    if (manifest["id"] != component or manifest["entrypoint"] != name
            or manifest["platform"] != "windows-x86_64" or manifest["backend"] != "cuda"
            or not re.fullmatch(r"\d+\.\d+\.\d+", version)
            or not exe.parent.name.startswith(version + "-")
            or preference not in ("active", version)):
        raise ValueError("Engine component mismatch")
    return str(exe), version


def config(route, exe, term):
    ctx, kv = str(route["context"]), route["kv"]
    cfg = dict(exe=exe, cwd=str(term), port=route["port"], host="127.0.0.1",
               model_name=route["model"], offline=True, open_browser=False,
               drafting="off", gpu=0, gpus_asked=True, lib_dirs=[], engine_ready_s=300)
    if route["port"] == 8095:
        pack = local("QWEN_PACK", True)
        native = str(local("QWEN_NATIVE"))
        tokenizer = pack / "tokenizer"
        cfg.update(arch="qwen4exp_q4_lite", thinking="off", ui_thinking_written="off",
                   effort="off", reasoning_effort="off", env={"STRATA_PREFILL_CPU_SHARE": "auto"},
                   sampling=dict(temperature=0.7, top_p=0.95, top_k=20, min_p=0.05),
                   qwen4_mtp=str(local("QWEN_MTP", True)), qwen4_mtp_mode="on", qwen4_mtp_spec=3,
                   args=["--pack", str(pack), "--native", native, "--native-dense-gguf", native,
                         "--ple-gguf", str(local("QWEN_PLE")), "--expert-profile", str(local("QWEN_EXPERT")),
                         "--ple-io", "direct", "--expert-cache", "auto", "--kv-grow", "--prefill", "4096",
                         "--kv", kv, "--spec", "3", "--max-context", ctx, "--conversation-cache-mib", "0",
                         "--vram-reserve-mib", "1280", "--prompt-cache", "7", "--prompt-cache-every",
                         "4096", "--prompt-cache-tail", "--prompt-cache-spread"])
    elif route["port"] == 8098:
        tokenizer = local("AMUSE_TOKENIZER", True)
        args = ["--model", str(local("AMUSE_MODEL")), "--ctx", ctx, "--parallel", "1", "--kv", kv]
        if route.get("draft"):
            args.extend(["--draft", str(local("AMUSE_DRAFT")), "--draft-k", str(route["draft"])])
        env = {"GLIMMER_KV_RESIDENT": str(route["resident"])} if "resident" in route else {}
        cfg.update(arch="muse-glimmer", family="glimmer", parallel=1, env=env, args=args,
                   sampling=dict(temperature=1.0, top_p=0.95, top_k=64),
                   reasoning_effort="low", reasoning_budget_tokens=128 if ctx == "262144" else 64)
    else:
        raise ValueError("Unknown model port")
    if not tokenizer.is_dir() or not any(tokenizer.iterdir()):
        raise ValueError("Missing tokenizer")
    cfg["tokenizer"] = str(tokenizer)
    return cfg


def watch(run):
    while not (run / "stop").exists():
        time.sleep(0.25)
    _thread.interrupt_main()


def main(mode, key, version, directory=None):
    for name in list(os.environ):
        if name.upper().startswith(("STRATA_", "GLIMMER_")) and name != "STRATA_HOME":
            del os.environ[name]
    os.environ.update(STRATA_OFFLINE="1", STRATA_NO_ACQUIRE="1", PYTHONNOUSERSITE="1")
    if mode == "serve":
        run = Path(directory).resolve(strict=True)
        state = local("ST_RUNTIME_DIR", True)
        if (run.parent != state / "strata" or ROOT in run.parents
                or not re.fullmatch("[a-f0-9]{32}", run.name)):
            raise ValueError("Invalid worker directory")
        # Keep worker output valid after the launcher window closes.
        log = open(run / "worker.log", "x", encoding="utf-8", buffering=1)
        sys.stdout = sys.stderr = log
    elif mode != "check":
        raise ValueError("Unknown worker mode")
    home = local("STRATA_HOME", True)
    term = home / "terminal/current"
    sys.modules["_wmi"] = None
    sys.path[:0] = [str(term), str(term / "tools")]
    os.chdir(term)
    route = read(CATALOG)[key]
    exe, selected = engine(home, SHAPES[route["port"]], version)
    cfg = config(route, exe, term)
    print(selected, flush=True)
    if mode == "check":
        return 0
    os.environ.update(STRATA_PROFILE_DIR=str(run / "localprofiles"), STRATA_RUNTIME_DIR=str(run))
    with (run / "config.json").open("x", encoding="utf-8") as stream:
        json.dump(cfg, stream)
    threading.Thread(target=watch, args=(run,), daemon=True).start()
    from serve import server
    sys.argv = ["serve.server", "--engine", "strata", "--config", str(run / "config.json"),
                "--host", "127.0.0.1", "--port", str(route["port"]), "--offline",
                "--strict-model", "--shutdown-timeout", "20", "--ready-file", str(run / "ready.json")]
    return server.main()


if __name__ == "__main__":
    raise SystemExit(main(*sys.argv[1:]))
