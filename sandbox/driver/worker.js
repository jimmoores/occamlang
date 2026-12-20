// The toolchain in a worker (a module worker), so that compiling never holds
// up the page.  Messages in:
//
//   { type: "init", toolchain: URL of the directory of occ21.wasm, tranx86.wasm,
//     sysroot.tar, razor-image.wasm, host/razor-link.js and sizes.json }
//   { type: "build", id, files, main, options }
//
// Messages out:
//
//   { type: "progress", part, done, total }   while the parts are fetched
//   { type: "ready" } or { type: "failed", message }
//                                             the tools are there
//   { type: "log", id, text }                 each command of a build
//   { type: "built", id, result }             the result of build ()

import { createToolchain } from './razor.js';

let toolchain = null;

/*
 * Fetch with progress; a part that cannot be fetched fails the toolchain.
 * SIZE is how many bytes the part has, if that is known: a server that
 * compresses what it sends gives the length of what it sends, not of what
 * arrives here.
 */
async function fetchBytes(url, part, size) {
	const response = await fetch(url);

	if (!response.ok) {
		throw new Error(`${url}: ${response.status} ${response.statusText}`);
	}

	const total = size || (response.headers.get('content-encoding') ? 0 : Number(response.headers.get('content-length')) || 0);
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

async function init({ toolchain: base }) {
	/*
	 * The sizes of the parts, so that the page can say how far the whole
	 * is from the start, and the version of the toolchain: the parts are
	 * asked for by that, so that a browser which still has parts of an
	 * older toolchain does not mix the two.
	 */
	const sizes = await fetch(new URL('sizes.json', base), { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : {}), () => ({}));
	const at = (name) => new URL(name + (sizes.version ? `?v=${encodeURIComponent(sizes.version)}` : ''), base).href;
	const parts = { occ21: 'occ21.wasm', tranx86: 'tranx86.wasm', library: 'sysroot.tar', image: 'razor-image.wasm' };

	for (const [part, file] of Object.entries(parts)) {
		postMessage({ type: 'progress', part, done: 0, total: sizes[file] || 0 });
	}

	const [occ21, tranx86, sysroot, image, linker] = await Promise.all([
		fetchBytes(at(parts.occ21), 'occ21', sizes[parts.occ21]).then((b) => WebAssembly.compile(b)),
		fetchBytes(at(parts.tranx86), 'tranx86', sizes[parts.tranx86]).then((b) => WebAssembly.compile(b)),
		fetchBytes(at(parts.library), 'library', sizes[parts.library]),
		fetchBytes(at(parts.image), 'image', sizes[parts.image]),
		import(at('host/razor-link.js')).then((m) => m.default)
	]);

	toolchain = createToolchain({ occ21, tranx86, sysroot, image, linker });
}

self.onmessage = async ({ data }) => {
	try {
		if (data.type === 'init') {
			await init(data);
			postMessage({ type: 'ready' });
		} else if (data.type === 'build') {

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
