// The toolchain in a worker (a module worker), so that compiling never holds
// up the page.  Messages in:
//
//   { type: "init", toolchain: URL of the directory of occ21.wasm, tranx86.wasm
//     and sysroot.tar, clang: URL of the module of the C compiler }
//   { type: "build", id, files, main, options }
//
// Messages out:
//
//   { type: "progress", part, done, total }   while the parts are fetched
//   { type: "ready" } or { type: "failed", message }
//                                             the tools are there
//   { type: "warm" } or { type: "cold", message }
//                                             the C compiler has been fetched
//                                             and has compiled something (it
//                                             is fetched as soon as the tools
//                                             are there, not at the first build)
//   { type: "log", id, text }                 each command of a build
//   { type: "built", id, result }             the result of build ()

import { createToolchain } from './razor.js';
import { yowaspCompiler } from './cc-yowasp.js';

let toolchain = null, warm = null;

/* fetch with progress; a part that cannot be fetched fails the toolchain */
async function fetchBytes(url, part) {
	const response = await fetch(url);

	if (!response.ok) {
		throw new Error(`${url}: ${response.status} ${response.statusText}`);
	}

	const total = Number(response.headers.get('content-length')) || 0;
	const reader = response.body.getReader(), chunks = [];
	let done = 0;

	for (;;) {
		const { value, done: end } = await reader.read();

		if (end) {
			break;
		}
		chunks.push(value);
		done += value.length;
		postMessage({ type: 'progress', part, done, total });
	}

	const all = new Uint8Array(done);
	let at = 0;

	for (const c of chunks) {
		all.set(c, at);
		at += c.length;
	}
	return all;
}

async function init({ toolchain: base, clang: clangUrl }) {
	const at = (name) => new URL(name, base).href;
	const [occ21, tranx86, sysroot, clang] = await Promise.all([
		fetchBytes(at('occ21.wasm'), 'occ21').then((b) => WebAssembly.compile(b)),
		fetchBytes(at('tranx86.wasm'), 'tranx86').then((b) => WebAssembly.compile(b)),
		fetchBytes(at('sysroot.tar'), 'library'),
		import(clangUrl)
	]);
	const fetchProgress = ({ doneLength, totalLength }) => postMessage({ type: 'progress', part: 'clang', done: doneLength, total: totalLength });

	const cc = yowaspCompiler(clang, { fetchProgress });

	toolchain = createToolchain({ occ21, tranx86, sysroot, cc });
	/* the compiler fetches itself when it is first used: use it now, so that the first program does not wait for it */
	warm = cc.prefetch().then(() => cc(['-c', 'warm.c', '-o', 'warm.o'], { 'warm.c': 'int warm;\n' }));
	warm.then(() => postMessage({ type: 'warm' }), (e) => postMessage({ type: 'cold', message: String(e && e.message || e) }));
}

self.onmessage = async ({ data }) => {
	try {
		if (data.type === 'init') {
			await init(data);
			postMessage({ type: 'ready' });
		} else if (data.type === 'build') {
			/* one use of the compiler at a time; a build after a failed fetch tries again, and says what is wrong */
			await warm.catch(() => {});

			const result = await toolchain.build({ files: data.files, main: data.main,
				options: { ...data.options, log: (text) => postMessage({ type: 'log', id: data.id, text }) } });

			postMessage({ type: 'built', id: data.id, result }, result.wasm ? [result.wasm.buffer] : []);
		}
	} catch (e) {
		postMessage(data.type === 'build'
			? { type: 'built', id: data.id, result: { ok: false, wasm: null, libraries: [], output: String(e && e.stack || e),
				diagnostics: [{ severity: 'error', file: data.main, line: 0, message: `the toolchain failed: ${e && e.message || e}` }] } }
			: { type: 'failed', message: String(e && e.message || e) });
	}
};
