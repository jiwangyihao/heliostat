#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail
export LC_ALL=C GIT_ALLOW_PROTOCOL=file GIT_NO_REPLACE_OBJECTS=1 UV_OFFLINE=1
umask 022
die() { echo "$*" >&2; exit 1; }
usage() {
  echo "Usage: $0 --dry-run | --output-dir DIR [--jobs N]"
  echo "Linux x86_64; Git, Python 3, GNU tar/gzip. Build: CMake >=3.24, Ninja, GCC >=13, CUDA >=13.0 (upstream release 13.0.2)."
  echo "Runtime needs compatible glibc, R580+, CUDA 13 cuBLAS and server dependencies (uv.lock)."
  echo "Verify in DIR: sha256sum -c basalt.tar.gz.sha256"
}
dry=0 out= jobs=2
while (($#)); do
  case $1 in
    --dry-run) dry=1 ;;
    --output-dir) out=${2:?missing output directory}; shift ;;
    --jobs) jobs=${2:?missing job count}; shift ;;
    -h|--help) usage; exit ;;
    *) usage >&2; exit 2 ;;
  esac
  shift
done
[[ $jobs =~ ^[1-9][0-9]*$ ]] || die "invalid job count"
root=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
mirror=$(realpath "$root/upstream/basalt")
if ((!dry)); then
  [[ -n $out ]] || { usage >&2; exit 2; }
  out=$(realpath -m -- "$out")
  [[ $out != "$mirror" && $out != "$mirror"/* ]] || die "output inside mirror"
  for f in "$out"/basalt.tar.gz{,.sha256}; do
    [[ ! -e $f && ! -L $f ]] || die "refusing to overwrite $f"
  done
  [[ $(uname -sm) == "Linux x86_64" ]] || die "need Linux x86_64"
fi
work=$(mktemp -d -- "$(realpath -- "${TMPDIR:-/tmp}")/sm120.XXXXXXXX")
trap 'rm -rf -- "${work:?}"' EXIT
cd "$work"
cp "$root/stable-upstream.lock" .
sha=$(python3 -c 'import json; print(json.load(open("stable-upstream.lock"))["pinned_sha"])')
[[ $sha =~ ^[a-f0-9]{40}$ ]] || die "invalid pinned_sha"
[[ $(git -c safe.directory="$mirror" -C "$mirror" rev-parse HEAD) == "$sha" ]] || die "mirror HEAD differs from pinned_sha $sha"
git -c safe.directory="$mirror" clone -q --no-local --no-checkout "$mirror" basalt
git -C basalt checkout -q --detach "$sha"
SOURCE_DATE_EPOCH=$(git -C basalt log -1 --format=%ct)
export SOURCE_DATE_EPOCH
echo "pinned_sha=$sha" | tee BUILD.txt
mkdir patches
shopt -s nullglob
for n in 01 02 03 04 05; do
  matches=("$root/patches/basalt/$n-"*.patch)
  ((${#matches[@]} == 1)) || die "expected exactly one patch $n"
  patch=patches/${matches[0]##*/}
  cp "${matches[0]}" "$patch"
  git -C basalt apply --index "$work/$patch"
  sha256sum "$patch" | tee -a BUILD.txt
done
cp -R "$root/src/shardsprint" shardsprint
for file in CMakeLists.txt hooks.hpp external_engram.cpp external_engram.hpp; do
  [[ -s shardsprint/$file ]] || die "missing shardsprint/$file"
done
sha256sum stable-upstream.lock shardsprint/{CMakeLists.txt,*.hpp,*.cpp} >> BUILD.txt
configure=(cmake -S basalt -B build -G Ninja -DCMAKE_BUILD_TYPE=Release
  -DCMAKE_CUDA_ARCHITECTURES=120 -DBASALT_MODELS=deepseek41 -DBASALT_PYTHON_ENV=OFF
  -DSHARDSPRINT_EXT=ON "-DSHARDSPRINT_DIR=$work/shardsprint")
build=(cmake --build build --target basalt --parallel "$jobs")
printf "%q " "${configure[@]}"; echo
printf "%q " "${build[@]}"; echo
if ((dry)); then
  echo "dry-run: patch replay only; no CUDA build or archive"
  exit
fi
# Upstream requirements.cmake checks the selected nvcc and host compiler.
"${configure[@]}"
"${build[@]}"
[[ -s basalt/bin/basalt && -x basalt/bin/basalt ]] || die "missing executable bin/basalt"
basalt/bin/basalt --version
cp BUILD.txt stable-upstream.lock basalt/
cp "$root/LICENSE" basalt/LICENSE.Heliostat
cd basalt
sha256sum bin/basalt >> BUILD.txt
tar --sort=name --mtime="@$SOURCE_DATE_EPOCH" --owner=0 --group=0 --numeric-owner -cf - bin/basalt serve data pyproject.toml uv.lock LICENSE THIRD_PARTY_LICENSES LICENSE.Heliostat BUILD.txt stable-upstream.lock | gzip -n > ../basalt.tar.gz
cd ..
[[ $(stat -c %s basalt.tar.gz) -le 536870912 ]] || die "panel limit: 512 MiB"
sha256sum basalt.tar.gz | tee basalt.tar.gz.sha256
mkdir -p -- "$out"
cp basalt.tar.gz.sha256 basalt.tar.gz "$out/"
(cd "$out" && sha256sum -c basalt.tar.gz.sha256)
