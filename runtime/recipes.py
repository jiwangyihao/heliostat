"""Offline Linux x86-64 command planner. Never executes the displayed commands.
Run: python3 -B -m runtime.recipes --engine llama --sm 120 --weights /content/weights
--verified-isa declares successful CPU microkernel tests, not just CPUID flags.
--hash reads every complete shard; skip it for a metadata-only preview.
"""
import argparse
import hashlib
import json
import os
import shlex
import shutil
from pathlib import Path

# Source: https://huggingface.co/api/models/huihui-ai/Huihui-DeepSeek-V4.1-Flash-1214-abliterated-GGUF/tree/7b26e8940a3041b479f1d328ab4450b42e79fd92/
MODEL_REV = "7b26e8940a3041b479f1d328ab4450b42e79fd92"
ENGINES = {
    "llama": ("llama.cpp", "a08d6ab729313aececdd998b2c803edce9600b87"),
    "ik": ("ik_llama.cpp", "fa3ca5b621458ef41a038d2454e2024a81cb89e4"),
}
PACKS = {
    "gsq": [
        ("ISTA-DASLab/GSQ-RCO-IQ1_S/DeepSeek-V4.1-Flash-1214-GSQ-RCO-IQ1_S-00001-of-00005.gguf", 5779776, "c969aaef09e15e76c0522a14be56b0c3b759c5235753a991d2869de1d8308390"),
        ("ISTA-DASLab/GSQ-RCO-IQ1_S/DeepSeek-V4.1-Flash-1214-GSQ-RCO-IQ1_S-00002-of-00005.gguf", 20674880288, "b3c1622054a132735433a0ceedb8d77de0bee89eac91bd1b617f39e036fc9a0a"),
        ("ISTA-DASLab/GSQ-RCO-IQ1_S/DeepSeek-V4.1-Flash-1214-GSQ-RCO-IQ1_S-00003-of-00005.gguf", 19119145312, "7b0ab4a9662ef8c55c6873574db0498838d18d7d91e3a0f6c27436de9bf58491"),
        ("ISTA-DASLab/GSQ-RCO-IQ1_S/DeepSeek-V4.1-Flash-1214-GSQ-RCO-IQ1_S-00004-of-00005.gguf", 39443632416, "d074b6f7a12319d48f6ec32dd292826679da3456d75e8ac3783a77a6475f5499"),
        ("ISTA-DASLab/GSQ-RCO-IQ1_S/DeepSeek-V4.1-Flash-1214-GSQ-RCO-IQ1_S-00005-of-00005.gguf", 24596993728, "d7b32ac2e780d6fe4ccd9785c41d380df6c7b003d7d737f4f72c301152a15db8"),
        ("ISTA-DASLab/DeepSeek-V4.1-Flash-1214-Engram-IQ4_NL.gguf", 110595290720, "ddac0174e07f396ddf1933e651b6e595681cadee1bb8719179ccae79fd3c214a"),
    ],
    "ud": [
        ("unsloth/UD-IQ1_S/DeepSeek-V4.1-Flash-1214-UD-IQ1_S-00001-of-00005.gguf", 5782368, "334a8fc65f282a19b6e9b1eaae0e87e2f4752f1455c2f819e6566b04d4bacef3"),
        ("unsloth/UD-IQ1_S/DeepSeek-V4.1-Flash-1214-UD-IQ1_S-00002-of-00005.gguf", 49120286048, "a6a5889f11afa63fd6aecd173cdfbce7e792a924cdbd6dc83edcd47dcc9584f2"),
        ("unsloth/UD-IQ1_S/DeepSeek-V4.1-Flash-1214-UD-IQ1_S-00003-of-00005.gguf", 48899708320, "50b4586dd6dbcc10325223c60519cde77e3e93ebed400f4b49113e27ea921c64"),
        ("unsloth/UD-IQ1_S/DeepSeek-V4.1-Flash-1214-UD-IQ1_S-00004-of-00005.gguf", 24358546240, "389ee98fcaa99d103585c9bd869b8fbf9469b968697466a9b74333a79948481c"),
        ("unsloth/UD-IQ1_S/DeepSeek-V4.1-Flash-1214-UD-IQ1_S-00005-of-00005.gguf", 110595290592, "64315411878314acf0910127e2c8693ad854d37517953218bf9570ac8bff5371"),
    ],
}
TIERS = ("generic", "avx2", "avx512", "amx")


def cpu_options(engine, verified):
    # Each declaration covers the lower tiers too. ik has no GGML_AMX_* switches.
    level = min(TIERS.index(verified), 2 if engine == "ik" else 3)
    opts = {"NATIVE": False, "AVX": level >= 1, "AVX2": level >= 1,
            "FMA": level >= 1, "F16C": level >= 1, "AVX512": level >= 2}
    if engine == "llama":
        opts["SSE42"] = level >= 1
        for name in ("AMX_TILE", "AMX_INT8", "AMX_BF16"):
            opts[name] = level >= 3
    return TIERS[level], [f"-DGGML_{k}={'ON' if v else 'OFF'}" for k, v in opts.items()]


def digest(path):
    sha = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(8 << 20), b""):
            sha.update(block)
    return sha.hexdigest()


def inspect_pack(root, entries, reserve, verify=False):
    # Keep existing partial files. Budget a full replacement, not a delta.
    missing, details = 0, []
    for name, size, expected in entries:
        path = root / name
        status = "missing_or_wrong_size"
        if path.is_file() and path.stat().st_size == size:
            status = "size_only"
            if verify:
                status = "verified" if digest(path) == expected else "wrong_hash"
        if status not in ("verified", "size_only"):
            missing += size
        details.append(dict(path=name, bytes=size, sha256=expected, status=status))
    free = shutil.disk_usage(root).free
    return dict(files=details, free_bytes=free, missing_bytes=missing, reserve_bytes=reserve,
                space_ok=free >= missing + reserve, hashes_verified=verify and missing == 0,
                cache_note="Single filesystem, one final copy. Budget separate caches or staging separately. Keep partial and shared files; nothing is removed.")


def plan(engine, root, sm, verified="generic", pack=None, reserve_gib=16, verify=False, jobs=None):
    pack = pack or ("gsq" if engine == "llama" else "ud")
    if engine == "ik" and pack == "gsq":
        raise ValueError("external PLE not verified for this ik revision; use embedded UD")
    if reserve_gib < 0 or (jobs is not None and jobs < 1):
        raise ValueError("reserve must be nonnegative and jobs positive")
    if not root.is_dir():
        raise ValueError("weights root must be an existing directory on the target filesystem")
    jobs = jobs or max(1, len(os.sched_getaffinity(0)) // 2)
    name, rev = ENGINES[engine]
    tier, flags = cpu_options(engine, verified)
    build = f"build/{engine}-{rev[:10]}-sm{sm}-{tier}"
    entries = PACKS[pack]
    inventory = inspect_pack(root, entries, reserve_gib << 30, verify)
    server = build + "/bin/llama-server"
    launch = [server, "-m", str(root / entries[0][0])]
    if pack == "gsq":
        launch += ["--ple", str(root / entries[-1][0]), "--lazy-mode", "on"]
    launch += ["-ngl", "99", "--n-cpu-moe", "20", "-c", "4096", "--host", "127.0.0.1", "--port", "8189"]
    commands = [["cmake", "-S", name, "-B", build, "-DGGML_CUDA=ON",
                 f"-DCMAKE_CUDA_ARCHITECTURES={sm}", "-DCMAKE_BUILD_TYPE=Release", *flags],
                ["cmake", "--build", build, "--target", "llama-server", "-j", str(jobs)],
                [server, "--help"], launch]
    return dict(mode="OFFLINE_PREVIEW_ONLY", engine=name, revision=rev, pack=pack,
                weight_revision=MODEL_REV, cpu=tier, disk=inventory,
                comparison="Compare engines only with identical weights, placement and inputs.",
                prerequisite="Use clean pinned checkout; check CUDA toolkit, ISA and server help before launch.",
                preview=[f'test "$(git -C {name} rev-parse HEAD)" = {rev}',
                         *map(shlex.join, commands)])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--engine", choices=ENGINES, default="llama")
    parser.add_argument("--sm", choices=("80", "89", "90", "120", "75"), required=True)
    parser.add_argument("--weights", type=Path, default=Path.cwd())
    parser.add_argument("--pack", choices=PACKS)
    parser.add_argument("--verified-isa", choices=TIERS, default="generic")
    parser.add_argument("--reserve-gib", type=int, default=16)
    parser.add_argument("--jobs", type=int)
    parser.add_argument("--hash", action="store_true")
    args = parser.parse_args()
    try:
        result = plan(args.engine, args.weights.resolve(), args.sm, args.verified_isa,
                      args.pack, args.reserve_gib, args.hash, args.jobs)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
