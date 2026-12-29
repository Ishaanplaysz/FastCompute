#!/bin/sh
# Tests what dxgkrnl.patch adds to the driver, without a graphics card. Needs gcc.
#   sh gpuva-test.sh <folder of the patched driver, for example /usr/src/dxgkrnl-...>
set -eu
src=$(cd "$1/src" && pwd)
here=$(cd "$(dirname "$0")" && pwd)
work=$HOME/gpuva-test
rm -rf "$work"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/linux"
touch "$work/linux/moduleparam.h" "$work/linux/sizes.h" "$work/linux/log2.h" "$work/dxgkrnl.h"
cp "$src/gpuva.c" "$src/include/uapi/misc/d3dkmthk.h" "$here/gpuva-test.c" "$work/"
cd "$work"
for check in address,undefined thread; do
	gcc -std=gnu11 -Wall -Wextra -O1 -g "-fsanitize=$check" -fno-sanitize-recover=all -I. -o "test-$check" gpuva-test.c -lpthread
	echo "== $check"
	setarch -R "./test-$check"
done
