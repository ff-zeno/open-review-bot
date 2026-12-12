#!/usr/bin/env bash
# Install pinned OpenGrep and deadcode into work/tools/bin. Idempotent.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
bin="${root}/work/tools/bin"
mkdir -p "${bin}"

# GitHub release asset digest for opengrep/opengrep v1.31.0 (api.github.com releases).
OPENGREP_VERSION="v1.31.0"
DEADCODE_VERSION="v0.52.0"

arch="$(uname -m)"
os="$(uname -s)"
case "${os}-${arch}" in
  Linux-x86_64|Linux-amd64)
    og_asset="opengrep_manylinux_x86"
    og_sha256="dbbe3c2058dbe600c449a8ba22ea79a1643a6660658400090d0323a8d0d31147"
    ;;
  Linux-aarch64|Linux-arm64)
    og_asset="opengrep_manylinux_aarch64"
    og_sha256="2b713a29a00237f85408b83002fc111db5b94c7fa8d263f0a93184a960655d9d"
    ;;
  *)
    echo "install-tools: unsupported platform ${os}-${arch}" >&2
    exit 1
    ;;
esac

og_dest="${bin}/opengrep"
if [[ -x "${og_dest}" ]]; then
  have="$(sha256sum "${og_dest}" | awk '{print $1}')"
  if [[ "${have}" == "${og_sha256}" ]]; then
    echo "opengrep ${OPENGREP_VERSION} already installed"
  else
    echo "opengrep hash mismatch (${have}); reinstalling ${OPENGREP_VERSION}"
    rm -f "${og_dest}"
  fi
fi

if [[ ! -x "${og_dest}" ]]; then
  url="https://github.com/opengrep/opengrep/releases/download/${OPENGREP_VERSION}/${og_asset}"
  tmp="$(mktemp)"
  echo "downloading ${url}"
  curl -fsSL -o "${tmp}" "${url}"
  got="$(sha256sum "${tmp}" | awk '{print $1}')"
  if [[ "${got}" != "${og_sha256}" ]]; then
    rm -f "${tmp}"
    echo "install-tools: opengrep sha256 mismatch: got ${got} want ${og_sha256}" >&2
    exit 1
  fi
  chmod +x "${tmp}"
  mv "${tmp}" "${og_dest}"
  echo "installed opengrep ${OPENGREP_VERSION}"
fi

if ! command -v go >/dev/null 2>&1; then
  echo "install-tools: go is required to install deadcode" >&2
  exit 1
fi

echo "installing deadcode @${DEADCODE_VERSION}"
GOBIN="${bin}" go install "golang.org/x/tools/cmd/deadcode@${DEADCODE_VERSION}"
echo "installed deadcode ${DEADCODE_VERSION} -> ${bin}/deadcode"

echo "tools in ${bin}:"
ls -l "${bin}/opengrep" "${bin}/deadcode"
