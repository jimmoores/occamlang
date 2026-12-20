#!/bin/sh
# Build what the sandbox needs of Razor, from a Razor source tree:
#
#   toolchain/occ21.wasm, tranx86.wasm, ilibr.wasm   the tools, as WASI commands
#   toolchain/sysroot.tar                            the libraries: what occ21 reads, and what is linked
#   toolchain/razor-image.wasm                       the run-time system, linked once ("razor --image")
#   toolchain/sizes.json                             how large those are, and a version of the whole
#   toolchain/host/                                  the JavaScript that links and runs a program
#
# usage: build-toolchain.sh RAZOR_SOURCE RAZOR_WASM_BUILD RAZOR_WASM_PREFIX [OUTPUT]
#
#   RAZOR_SOURCE        a checkout of Razor
#   RAZOR_WASM_BUILD    its build directory for --target=wasm32-unknown-wasi (after "make")
#   RAZOR_WASM_PREFIX   where that build was installed ("make install")
#   OUTPUT              default: toolchain/ beside this script
#
# The build has to be one whose libraries were translated without the C
# compiler, which is what the sandbox's linker can link:
#
#   RAZOR_WASM_DIRECT=1 make && RAZOR_WASM_DIRECT=1 make install
#
# WASI_SDK_PATH names the wasi-sdk (it compiles the tools, and links the
# image; nothing of it goes into the sandbox).  The tools are built in
# RAZOR_WASM_BUILD/sandbox-tools, which must not exist yet (nothing is
# removed: choose another build directory, or move the old one away).

set -eu

[ $# -ge 3 ] || { sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'; exit 64; }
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

# the image: the run-time system and what the libraries have in C, linked by the wasi-sdk's linker
"$prefix/bin/$triple-razor" --image -o "$out/razor-image.wasm"
echo "built razor-image.wasm"

# the library: what occ21 reads, and the occam libraries that programs are linked with
stage=$tools/sysroot
mkdir -p "$stage/vtlib" "$stage/vtinclude" "$stage/lib"
cp "$prefix/share/razor/$triple-vtlib/"* "$stage/vtlib/"
cp "$prefix/share/razor/$triple-vtinclude/"* "$stage/vtinclude/"
cp "$prefix/lib/razor/$triple/"liboccam_*.a "$stage/lib/"
(cd "$stage" && COPYFILE_DISABLE=1 tar --format ustar -cf "$out/sysroot.tar" vtlib vtinclude lib)
echo "built sysroot.tar"

# what links a program, what runs one in a page, and (for the tests) under node
for f in razor-link.js razor-rt.js razor-term.js razor-web.js razor-plugin-web.js razor.html razor-node.mjs razor-nodelib.mjs package.json; do
	cp "$prefix/share/razor/wasm/$f" "$out/host/"
done

# how large the parts are that a page fetches, for its progress bar, and a
# version that changes whenever one of them does (a page asks for the parts
# by it, so that it never has parts of two toolchains)
{
	printf '{"version": "%s"' "$(cat "$out/occ21.wasm" "$out/tranx86.wasm" "$out/sysroot.tar" "$out/razor-image.wasm" "$out/host/razor-link.js" | cksum | tr ' ' '-')"
	for f in occ21.wasm tranx86.wasm sysroot.tar razor-image.wasm; do
		printf ', "%s": %s' "$f" "$(wc -c < "$out/$f" | tr -d ' ')"
	done
	printf '}\n'
} > "$out/sizes.json"

git -C "$src" rev-parse HEAD > "$out/RAZOR_REVISION" 2>/dev/null || true
ls -l "$out"
