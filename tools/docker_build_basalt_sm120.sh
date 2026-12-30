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
trap cleanup EXIT
mkdir "$tmp/source" "$tmp/result"
git -C "$repo" archive "$rev" | tar -x -C "$tmp/source"
patches=(patches/basalt/{01-external-engram,02-telemetry,03-autotune,04-kernels}.patch)
for p in "${patches[@]}"; do
  (cd "$tmp/source" && git apply - < "$OLDPWD/$p")
done
cp -r src/shardsprint "$tmp/shardsprint"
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
cmake -S source -B build -G Ninja -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTING=ON -DBASALT_PYTHON_ENV=OFF \
  -DBASALT_MODELS=deepseek41 -DCMAKE_CUDA_ARCHITECTURES=120 -DBASALT_CUDA_RUNPATH=OFF \
  -DSHARDSPRINT_EXT=ON -DSHARDSPRINT_DIR=/work/shardsprint
cmake --build build -j 24
ctest -j 6 --test-dir build -L cpu --no-tests=error --output-on-failure
cp source/bin/basalt result/
BUILD
mkdir -p "$out"
cp "$tmp/result/basalt" "$out/"
