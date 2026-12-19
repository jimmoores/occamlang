#!/bin/sh
# Build what the sandbox needs of Razor, from a Razor source tree:
#
#   toolchain/occ21.wasm, tranx86.wasm, ilibr.wasm   the tools, as WASI commands
#   toolchain/sysroot.tar                            the libraries they and the C compiler read
#   toolchain/host/                                  the JavaScript that runs a compiled program
#
# usage: build-toolchain.sh RAZOR_SOURCE RAZOR_WASM_BUILD RAZOR_WASM_PREFIX [OUTPUT]
#
#   RAZOR_SOURCE        a checkout of the wasm32-port branch of Razor
#   RAZOR_WASM_BUILD    its build directory for --target=wasm32-unknown-wasi (after "make")
#   RAZOR_WASM_PREFIX   where that build was installed ("make install")
#   OUTPUT              default: toolchain/ beside this script
#
# WASI_SDK_PATH names the wasi-sdk.  The tools are built in
# RAZOR_WASM_BUILD/sandbox-tools, which must not exist yet (nothing is
# removed: choose another build directory, or move the old one away).

set -eu

[ $# -ge 3 ] || { sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 64; }
src=$(cd "$1" && pwd)
build=$(cd "$2" && pwd)
prefix=$(cd "$3" && pwd)
here=$(cd "$(dirname "$0")" && pwd)
out=${4:-$here/toolchain}
sdk=${WASI_SDK_PATH:?set WASI_SDK_PATH to the wasi-sdk}
triple=wasm32-unknown-wasi
tools=$build/sandbox-tools

[ ! -e "$tools" ] || { echo "$tools exists already" 1>&2; exit 1; }
mkdir -p "$tools" "$out/host"

cc=$sdk/bin/wasm32-wasip1-clang
ar=$sdk/bin/llvm-ar
ranlib=$sdk/bin/llvm-ranlib
buildtriple=$("$src/config.guess")

# configure_and_make NAME SOURCE-DIRECTORY CFLAGS LIBS
configure_and_make () {
	mkdir "$tools/$1"
	(
		cd "$tools/$1"
		KROC_BUILD_ROOT=$build KROC_SRC_ROOT=$src "$src/$2/configure" --host=wasm32-wasi --build="$buildtriple" --target=$triple \
			CC="$cc" AR="$ar" RANLIB="$ranlib" CFLAGS="$3" LIBS="$4" > configure.log 2>&1
		make AR="$ar" > make.log 2>&1
	) || { echo "$1: failed; see $tools/$1/configure.log and make.log" 1>&2; exit 1; }
	cp "$tools/$1/$1" "$out/$1.wasm"
	echo "built $1.wasm"
}

# occ21 leaves a deep parse through longjmp: WebAssembly's exceptions do that
configure_and_make occ21 compiler/occ21 "-O2 -mllvm -wasm-enable-sjlj" "-lsetjmp"
configure_and_make tranx86 translator/tranx86 "-O2" ""
configure_and_make ilibr bin/ilibr "-O2" ""

# the library: what occ21 reads, the C headers of the kernel, and what is linked
stage=$tools/sysroot
mkdir -p "$stage/vtlib" "$stage/vtinclude" "$stage/include" "$stage/lib"
cp "$prefix/share/razor/$triple-vtlib/"* "$stage/vtlib/"
cp "$prefix/share/razor/$triple-vtinclude/"* "$stage/vtinclude/"
cp "$prefix/include/razor/$triple/razor/"*.h "$stage/include/"
cp "$prefix/lib/razor/$triple/"*.a "$prefix/lib/razor/$triple/rtsmain.o" "$stage/lib/"
(cd "$stage" && COPYFILE_DISABLE=1 tar --format ustar -cf "$out/sysroot.tar" vtlib vtinclude include lib)
echo "built sysroot.tar"

# what runs a program in a page, and (for the tests) under node
for f in razor-rt.js razor-term.js razor-web.js razor-plugin-web.js razor.html razor-node.mjs razor-nodelib.mjs package.json; do
	cp "$prefix/share/razor/wasm/$f" "$out/host/"
done

git -C "$src" rev-parse HEAD > "$out/RAZOR_REVISION" 2>/dev/null || true
ls -l "$out"
