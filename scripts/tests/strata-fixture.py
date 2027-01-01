"""Cross-platform tests without a GPU, installed engine or private files."""
import json
import os
from pathlib import Path
import runpy
from tempfile import TemporaryDirectory

worker = runpy.run_path(str(Path(__file__).resolve().parents[2] / "runtime/strata/worker.py"))
routes = worker["read"](worker["CATALOG"])
assert len(routes) == 8
with TemporaryDirectory() as folder:
    home = Path(folder).resolve()
    for key in ["QWEN_PACK", "QWEN_MTP", "AMUSE_TOKENIZER"]:
        os.environ[key] = str(home)
    for key in ["QWEN_NATIVE", "QWEN_EXPERT", "QWEN_PLE", "AMUSE_MODEL", "AMUSE_DRAFT"]:
        os.environ[key] = str(home / "model.stub")
    (home / "model.stub").touch()
    (home / "tokenizer").mkdir()
    (home / "tokenizer/example").touch()
    for shape in worker["SHAPES"].values():
        family, component, name = shape
        base = home / "components/shapes" / family / "engine"
        dest = base / "0.1.94-windows-x86_64-cuda-test"
        dest.mkdir(parents=True)
        (dest / name).touch()
        manifest = dest / "engine-component.json"
        metadata = dict(id=component, entrypoint=name, platform="windows-x86_64", backend="cuda", version="0.1.94")
        manifest.write_text(json.dumps(metadata), encoding="utf-8")
        assert worker["engine"](home, shape, "0.1.94") == (str(dest / name), "0.1.94")
        metadata["id"] = "other"
        manifest.write_text(json.dumps(metadata), encoding="utf-8")
        for invalid in ["0.1.94", "../other", "0.1.95"]:
            try:
                worker["engine"](home, shape, invalid)
            except ValueError:
                continue
            raise AssertionError("accepted invalid engine")
    for key, route in routes.items():
        cfg = worker["config"](route, "example", home)
        args = cfg["args"]
        assert cfg["host"] == "127.0.0.1" and cfg["offline"] and not cfg["open_browser"]
        assert cfg["port"] in (8095, 8098) and cfg["model_name"] == route["model"]
        flag = "--max-context" if cfg["port"] == 8095 else "--ctx"
        assert int(args[args.index(flag) + 1]) == route["context"]
        assert args[args.index("--kv") + 1] == route["kv"]
        assert ("--draft" in args) == (key == "fast")
        assert ("GLIMMER_KV_RESIDENT" in cfg["env"]) == (key == "offload")
        if cfg["port"] == 8095:
            assert cfg["qwen4_mtp_spec"] == 3
    del os.environ["QWEN_NATIVE"]
    try:
        worker["config"](routes["daily"], "example", home)
    except ValueError:
        pass
    else:
        raise AssertionError("accepted missing native model")
print("Verified offline profiles and component rollback")
