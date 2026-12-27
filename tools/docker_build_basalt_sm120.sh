#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail
cd "$(dirname "$0")/.."
repo=upstream/basalt
rev=4274fc8921145eb448fecae45f8649bb38ee343f
image=nvidia/cuda:13.0.2-devel-ubuntu24.04
out=artifacts/builds/basalt-sm120
clean() {
  [[ $(git -C "$repo" rev-parse HEAD) == "$rev" ]] || return 1
  local status
  status=$(git -C "$repo" status --porcelain) || return 1
  [[ -z $status ]]
}
clean || { echo "wrong or dirty Basalt checkout" >&2; exit 1; }
tmp=$(mktemp -d /tmp/basalt-sm120-build-XXXXXXXX)
cleanup() {
  [[ $tmp =~ ^/tmp/basalt-sm120-build-[[:alnum:]]{8}$ && $(realpath "$tmp") == "$tmp" ]] && rm -rf -- "$tmp"
}
trap 'rc=$?; if (( rc )) && [[ -f $tmp/result/verify.txt ]]; then awk "1" "$tmp/result/verify.txt"; fi; cleanup' EXIT
mkdir "$tmp/source" "$tmp/result"
git -C "$repo" archive "$rev" | tar -x -C "$tmp/source"
patches=(patches/basalt/{01-external-engram,02-telemetry,03-autotune,04-kernels}.patch)
for p in "${patches[@]}"; do
  (cd "$tmp/source" && git apply - < "$OLDPWD/$p")
done
cp -r src/shardsprint "$tmp/shardsprint"
sha256sum "${patches[@]}" src/shardsprint/* > "$tmp/inputs"
if [[ ${1:-} == --prepare-only ]]; then echo "patched $rev"; exit; fi
[[ $# == 0 ]] || exit 2
uv pip install --link-mode copy --target "$tmp/tools" cmake==3.31.6 ninja==1.11.1.4
id=$(docker image inspect -f "{{.Id}}" "$image")
py=$(python3.13 -c "import sys; print(sys.base_prefix)")
[[ -x $py/bin/python3 && $py != /usr && $py != /usr/local ]] || { echo "need standalone Python 3.13" >&2; exit 1; }
uv export --project "$tmp/source" --frozen --no-dev --output-file "$tmp/requirements.txt" >/dev/null
uv pip install --python "$py/bin/python3" --link-mode copy --target "$tmp/packages" --require-hashes -r "$tmp/requirements.txt"
docker run --rm -i --cpuset-cpus="1-14,17-30" --network none -v "$py:/opt/python:ro" -v "$tmp:/work" -w /work "$id" bash -seu -o pipefail <<'BUILD'
export PYTHONPATH=/work/packages
export PATH=/opt/python/bin:/work/tools/cmake/data/bin:/work/tools/bin:$PATH
[[ $CUDA_VERSION == 13.0.2 ]]
nvcc --version; g++ --version; cmake --version; ninja --version
SECONDS=0
cmake -S source -B build -G Ninja -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTING=ON -DBASALT_PYTHON_ENV=OFF \
  -DBASALT_MODELS=deepseek41 -DCMAKE_CUDA_ARCHITECTURES=120 -DBASALT_CUDA_RUNPATH=OFF \
  -DSHARDSPRINT_EXT=ON -DSHARDSPRINT_DIR=/work/shardsprint
cmake --build build -j 24
echo "$SECONDS" > seconds
exec > result/verify.txt 2>&1
set -x
python3 --version
ninja -C build -t commands basalt | grep -F libcudart_static.a | grep -F libshardsprint_ext.a
nvcc --version; g++ --version; cmake --version; ninja --version
cp source/bin/basalt result/
cd result
readelf -d basalt > dynamic
cat dynamic
if grep -E "NEEDED.*lib(cudart|cublas)" dynamic; then exit 1; fi
ldd basalt > deps; cat deps
if grep "not found" deps; then exit 1; fi
readelf -V basalt | grep -oE "(GLIBC|GLIBCXX)_[0-9.]+" | sort -Vu > symbols
cat symbols
cuobjdump --list-elf basalt > cubins; cat cubins
grep -q sm_120 cubins
cuobjdump --list-ptx basalt
./basalt --help > help 2>&1; cat help
if ! grep -q -- --ple-file help; then echo "--ple-file not listed in help"; fi
rc=0; ./basalt --ple-file > diagnostic 2>&1 || rc=$?
cat diagnostic; test "$rc" = 2; grep -F -- "--ple-file requires one unique file path" diagnostic
rc=0; ctest -j 6 --test-dir ../build -L cpu --no-tests=error --output-on-failure || rc=$?
echo "$rc" > ../ctest-status
BUILD
clean
sha256sum -c "$tmp/inputs"
mkdir -p "$out"
(cd "$tmp/result" && file basalt >> verify.txt && sha256sum basalt > basalt.sha256)
python3 - "$tmp" "$rev" "$image" "$id" <<'PY'
import json, sys
from pathlib import Path
root, rev, image, digest = sys.argv[1:]
result = Path(root) / "result"
data = dict(upstream=rev, image=image, image_id=digest, cuda="13.0.2", arch=120,
            models=["deepseek41"], SHARDSPRINT_EXT=True, cpuset="1-14,17-30",
            ctest_exit=int(Path(root, "ctest-status").read_text()),
            build_seconds=int(Path(root, "seconds").read_text()), dirty=0,
            sha256=(result / "basalt.sha256").read_text().split()[0],
            inputs={name: h for h, name in (line.split(maxsplit=1) for line in Path(root, "inputs").read_text().splitlines())},
            ple_file_in_help="--ple-file" in (result / "help").read_text(), ple_file_parser=True)
for abi in ("GLIBC", "GLIBCXX"):
    data[abi] = [s for s in (result / "symbols").read_text().splitlines() if s.startswith(abi + "_")][-1]
(result / "build-manifest.json").write_text(json.dumps(data, indent=2) + "\n")
PY
cp "$tmp/result/"{basalt,basalt.sha256,verify.txt,build-manifest.json} "$out/"
(cd "$out" && sha256sum -c basalt.sha256)
exit "$(<"$tmp/ctest-status")"
