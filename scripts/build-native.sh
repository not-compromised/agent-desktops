#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../native"
mkdir -p bin
for helper in keyboard pointer still held; do
  make -C "$helper" "omabox-$helper"
  install -m755 "$helper/omabox-$helper" "bin/agent-desktop-$helper"
done
for helper in keyboard pointer; do
  make -C "$helper" "omabox-real-$helper"
  install -m755 "$helper/omabox-real-$helper" "bin/agent-desktop-real-$helper"
done
