// The C compiler of the toolchain, from the YoWASP build of Clang and LLD
// (a WebAssembly program itself).  CLANG is that package's module
// ({ runClang, Exit }); the result is what createToolchain () takes as cc.
//
// This is the part of the toolchain that is meant to be replaced: nothing
// else knows that C is compiled, or by what.

export function yowaspCompiler(clang, { fetchProgress } = {}) {
	const decoder = new TextDecoder();

	async function cc(args, tree) {
		let stderr = '';
		const collect = (bytes) => {
			if (bytes) {
				stderr += typeof bytes === 'string' ? bytes : decoder.decode(bytes);
			}
		};

		try {
			return await clang.runClang(['clang', ...args], tree, { stdout: collect, stderr: collect, fetchProgress });
		} catch (e) {
			if (e instanceof clang.Exit) {
				throw Object.assign(new Error(`clang: exit ${e.code}`), { code: e.code, stderr });
			}
			throw Object.assign(e, { stderr });
		}
	}

	/*
	 * Fetch the compiler without compiling anything.  (It also fetches
	 * itself when it is first used, but then without telling
	 * fetchProgress: the package's first step of a compilation does not
	 * pass its options on.)
	 */
	cc.prefetch = () => clang.runClang(null, {}, { fetchProgress });
	return cc;
}
