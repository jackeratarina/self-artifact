#!/bin/sh
# Download the two models used by docker-compose.covers.yml into ./covers-models (or $1),
# pinned to exact revisions and checked against their SHA-256. About 2 GB; safe to run again
# (finished files are kept, interrupted downloads resume).
#
#   SDXS-512-DreamShaper, GGUF Q8_0 (683 MB, OpenRAIL++): draws a 512×512 picture in one step.
#     https://huggingface.co/concedo/sdxs-512-tinySDdistilled-GGUF (from IDKiro/sdxs-512-dreamshaper)
#   Qwen3.5-2B-Instruct, GGUF Q4_K_M (1.3 GB, Apache-2.0): writes the English scene from a title in
#     any language. https://huggingface.co/unsloth/Qwen3.5-2B-GGUF
set -eu

dir=${1:-covers-models}
mkdir -p "$dir"

fetch() { # url name sha256
  if [ -f "$dir/$2" ] && echo "$3  $dir/$2" | sha256sum -c - >/dev/null 2>&1; then
    echo "ok      $2"
    return
  fi
  echo "fetch   $2"
  curl -fL --retry 3 -C - -o "$dir/$2.part" "$1"
  if ! echo "$3  $dir/$2.part" | sha256sum -c - >/dev/null; then
    rm -f "$dir/$2.part"
    echo "error: $2 does not match its SHA-256; deleted, run again" >&2
    exit 1
  fi
  mv "$dir/$2.part" "$dir/$2"
  echo "ok      $2"
}

fetch "https://huggingface.co/concedo/sdxs-512-tinySDdistilled-GGUF/resolve/3144d898d61492f8382ffcabec055733fc5b2a0e/sdxs-512-tinySDdistilled_Q8_0.gguf" \
  sdxs-512-tinySDdistilled_Q8_0.gguf 409ab23582ee074c6b9d5395784fc0741b0599fb9d138686c69087c71678eb6a
fetch "https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/f6d5376be1edb4d416d56da11e5397a961aca8ae/Qwen3.5-2B-Q4_K_M.gguf" \
  Qwen3.5-2B-Q4_K_M.gguf aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223
echo "models are in $dir"
