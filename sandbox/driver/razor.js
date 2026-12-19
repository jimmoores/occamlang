// The Razor compiler driver for the browser: what bin/razor does for the
// wasm32 target, with every tool itself a WebAssembly program.
//
//   project files  ->  occ21  ->  tranx86 -mwasm32  ->  C compiler  ->  PROGRAM.wasm
//
// The same module runs in a page, in a worker and under node.  It knows
// nothing of where its parts come from: createToolchain () is given them.

import { Dir, File, run } from './wasi.js';

/* what bin/razor gives the tools for this target */
const OCC21_OPTIONS = ['-t8', '-w', '-y', '-znd', '-znec', '-udo', '-zncc', '-init', '-xin', '-mobiles', '-mpt',
	'-etc', '-zcxdiv', '-zcxrem', '-zzs', '-revalt', '-zen', '-zep', '-npc'];
const TRANX86_OPTIONS = ['-kc', '-mwasm32', '-nec'];
const CC_OPTIONS = ['-O2', '-fomit-frame-pointer', '-std=gnu17', '-fno-strict-aliasing'];
const EXPORTS = ['razor_abi', 'razor_host_init', 'razor_run', 'razor_wake_delay_us', 'razor_event', 'razor_waiting'];
const WASM_PAGE = 65536;

/* the library is a directory of the project's own, under a name that no file of a project has */
const SYSROOT = '.razor';
const ISEARCH = `.:${SYSROOT}/vtinclude:${SYSROOT}/vtlib`;

//{{{  untar (bytes)
/* the files of a tar archive: [path, bytes] */
export function* untar(bytes) {
	const decoder = new TextDecoder();
	const field = (at, len) => decoder.decode(bytes.subarray(at, at + len)).replace(/\0.*$/s, '');

	for (let at = 0; at + 512 <= bytes.length;) {
		const name = field(at, 100);

		if (name === '') {
			break;
		}

		const size = parseInt(field(at + 124, 12).trim() || '0', 8), type = field(at + 156, 1), prefix = field(at + 345, 155);

		if (type === '0' || type === '') {
			yield [(prefix ? prefix + '/' : '') + name, bytes.subarray(at + 512, at + 512 + size)];
		}
		at += 512 + Math.ceil(size / 512) * 512;
	}
}
//}}}
//{{{  dependencies (files, main)
const DIRECTIVE = /^[ \t]*#(INCLUDE|USE)[ \t]+"([^"]+)"/gm;

/*
 * Which files of the project are compiled, and in which order.
 *
 * A file that another one names with #USE is compiled by itself, before
 * the file that uses it; a file named with #INCLUDE is part of the file
 * that includes it.  Names that are no file of the project are the
 * library's.  FILES is a Map of path -> text; MAIN the path of the
 * program's main file.  Gives { units: [path...] } with MAIN last, or
 * { error: { file, line, message } }.
 */
export function dependencies(files, main) {
	const uses = new Map();	/* unit -> [{ unit, file, line }] */
	const order = [], state = new Map();
	let error = null;

	const lineOf = (text, index) => text.slice(0, index).split('\n').length;
	/* the file of the project that NAME, written in FROM, means */
	const resolve = (name, from, extensions) => {
		const dir = from.includes('/') ? from.slice(0, from.lastIndexOf('/') + 1) : '';

		for (const base of [dir + name, name]) {
			for (const ext of extensions) {
				const path = normalise(base + ext);

				if (files.has(path)) {
					return path;
				}
			}
		}
		return null;
	};
	/* the units that FILE uses, through what it includes too */
	const scan = (file, into, seen) => {
		if (seen.has(file)) {
			return;
		}
		seen.add(file);

		const text = files.get(file);

		for (const m of text.matchAll(DIRECTIVE)) {
			if (m[1] === 'INCLUDE') {
				const included = resolve(m[2], file, ['']);

				if (included !== null) {
					scan(included, into, seen);
				}
			} else {
				const name = m[2].replace(/\.(tce|lib)$/, '');
				const unit = resolve(name, file, ['.occ']);

				if (unit !== null) {
					into.push({ unit, file, line: lineOf(text, m.index) });
				}
			}
		}
	};
	const visit = (unit, via) => {
		if (error || state.get(unit) === 'done') {
			return;
		}
		if (state.get(unit) === 'open') {
			error = { file: via.file, line: via.line, message: `${unit} is used by a file that it uses itself` };
			return;
		}
		state.set(unit, 'open');

		const list = [];

		scan(unit, list, new Set());
		uses.set(unit, list);
		for (const use of list) {
			visit(use.unit, use);
		}
		state.set(unit, 'done');
		order.push(unit);
	};

	if (!files.has(main)) {
		return { error: { file: main, line: 0, message: `${main} is not a file of the project` } };
	}
	visit(main, null);
	return error ? { error } : { units: order };
}

function normalise(path) {
	const parts = [];

	for (const part of path.split('/')) {
		if (part === '..') {
			parts.pop();
		} else if (part !== '' && part !== '.') {
			parts.push(part);
		}
	}
	return parts.join('/');
}
//}}}
//{{{  diagnostics (text)
const MESSAGE = /^(Error|Warning|Serious|Fatal|Information)-occ21-([^(\n]*)\((\d+)\)- ?(.*)$/gm;

/* what occ21 said, as a list: { severity: "error" | "warning", file, line, message } */
export function diagnostics(text) {
	const list = [];

	for (const m of text.matchAll(MESSAGE)) {
		list.push({ severity: m[1] === 'Warning' || m[1] === 'Information' ? 'warning' : 'error', file: m[2], line: Number(m[3]), message: m[4] });
	}
	return list;
}
//}}}

//{{{  createToolchain (parts)
/*
 * PARTS:
 *
 *   occ21, tranx86   WebAssembly.Module of each tool (WASI commands)
 *   sysroot          the bytes of the tar archive of the library: vtlib/,
 *                    vtinclude/ (what occ21 reads), include/ (the C headers
 *                    of the kernel) and lib/ (the kernel and the C parts of
 *                    the libraries)
 *   cc               the C compiler: async (args, tree) => tree, where a
 *                    tree is { name: tree | Uint8Array | string }; it runs
 *                    "clang ARGS" in the directory that TREE is, gives the
 *                    directory afterwards, and throws an error with .code
 *                    and .stderr when the compiler fails
 *
 * Gives { build }.
 */
export function createToolchain({ occ21, tranx86, sysroot, cc }) {
	const library = new Dir();

	for (const [path, bytes] of untar(sysroot)) {
		library.put(path, bytes);
	}

	/* the same files as the compiler's trees see them (files are shared, not copied) */
	const tree = (dir) => {
		const t = {};

		for (const [name, node] of dir.entries) {
			t[name] = node instanceof Dir ? tree(node) : node.data;
		}
		return t;
	};
	const ccLibrary = { include: tree(library.find('include')), lib: tree(library.find('lib')) };

	//{{{  build (project, options)
	/*
	 * Compile and link a program.
	 *
	 *   files    { path: text } the files of the project
	 *   main     the path of the main file
	 *   options  debug        run-time errors name the PROC, file and line
	 *            stopErrors   STOP error mode (default HALT)
	 *            maxMemory    megabytes of memory the program may grow to
	 *                         (default 256; 0 for no limit of its own)
	 *            log          (text) => void, for each command as it runs
	 *
	 * Gives { ok, wasm, diagnostics, output, libraries }: the program
	 * (bytes) when ok; what occ21 found, as a list; everything the tools
	 * wrote, as text; the libraries that were linked.
	 */
	async function build({ files, main, options = {} }) {
		const log = options.log || (() => {});
		const result = { ok: false, wasm: null, diagnostics: [], output: '', libraries: [] };
		const say = (text) => {
			result.output += text;
		};
		const sources = new Map(Object.entries(files).map(([path, text]) => [normalise(path), text]));
		const deps = dependencies(sources, normalise(main));

		if (deps.error) {
			result.diagnostics.push({ severity: 'error', ...deps.error });
			say(`${deps.error.file}(${deps.error.line})- ${deps.error.message}\n`);
			return result;
		}

		/* the directory that the tools run in: the project, and the library */
		const work = new Dir();

		work.entries.set(SYSROOT, library);
		for (const [path, text] of sources) {
			work.put(path, text);
		}

		/* the directories of the project, so that a file is found by its name alone from anywhere in it */
		const dirs = new Set(Array.from(sources.keys(), (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '.')));
		const env = { ISEARCH: [...dirs].filter((d) => d !== '.').map((d) => `./${d}`).concat(ISEARCH).join(':') };
		const tool = async (module, name, args) => {
			log(`${name} ${args.join(' ')}`);

			const r = await run(module, { args: [name, ...args], env, root: work });

			say(r.stdout + r.stderr);
			return r;
		};
		const libraries = [], ldflags = [], objects = [];

		for (const unit of deps.units) {
			const base = unit.replace(/\.occ$/, ''), isMain = unit === deps.units[deps.units.length - 1];
			//{{{  occ21
			const compiled = await tool(occ21, 'occ21', [...OCC21_OPTIONS, unit, '-o', `${base}.tce`]);

			result.diagnostics.push(...diagnostics(compiled.stdout + compiled.stderr));
			if (compiled.code !== 0 || work.find(`${base}.tce`) === null) {
				if (!result.diagnostics.some((d) => d.severity === 'error')) {
					result.diagnostics.push({ severity: 'error', file: unit, line: 0, message: `occ21 failed (status ${compiled.code})` });
				}
				return result;
			}
			//}}}
			//{{{  tranx86
			const options86 = [...TRANX86_OPTIONS, ...(isMain ? [] : ['-c']), ...(options.debug ? ['-dX'] : []), ...(options.stopErrors ? ['-S'] : [])];
			const translated = await tool(tranx86, 'tranx86', [...options86, '-o', `${base}.tce.c`, `${base}.tce`]);

			if (translated.code !== 0 || work.find(`${base}.tce.c`) === null) {
				result.diagnostics.push({ severity: 'error', file: unit, line: 0,
					message: (translated.stderr.trim().split('\n').filter((l) => /error|fatal/i.test(l)).join('; ') || `tranx86 failed (status ${translated.code})`) });
				return result;
			}

			/* what the module asks the linker for */
			const pragmas = await run(tranx86, { args: ['tranx86', '-mwasm32', '-C', `${base}.tce`], env, root: work });

			for (const line of pragmas.stdout.split('\n')) {
				const words = line.trim().split(/\s+/);

				if (words[0] === '.USELIB' && words[1] && !libraries.includes(words[1])) {
					libraries.push(words[1]);
				} else if (words[0] === '.LDFLAGS') {
					ldflags.push(...words.slice(1));
				}
			}
			//}}}
			objects.push({ base, isMain });
		}
		result.libraries = libraries;

		//{{{  the C compiler
		work.entries.delete(SYSROOT);

		let dir = { ...tree(work), [SYSROOT]: ccLibrary };
		const compile = async (args) => {
			log(`clang ${args.join(' ')}`);
			try {
				dir = await cc(args, dir);
				return true;
			} catch (e) {
				say(e.stderr || String(e.message || e));
				result.diagnostics.push({ severity: 'error', file: normalise(main), line: 0,
					message: `the C compiler failed${e.code !== undefined ? ` (status ${e.code})` : ''}: ${(e.stderr || e.message || '').trim().split('\n').slice(-3).join(' ')}` });
				return false;
			}
		};

		for (const { base } of objects) {
			if (!await compile([...CC_OPTIONS, '-I.', `-I${SYSROOT}/include`, '-c', `${base}.tce.c`, '-o', `${base}.o`])) {
				return result;
			}
		}

		const maxMemory = options.maxMemory === undefined ? 256 : options.maxMemory;
		const mainFirst = [...objects.filter((o) => o.isMain), ...objects.filter((o) => !o.isMain).reverse()];
		const out = `${objects[objects.length - 1].base}.wasm`;

		/* the libraries in reverse: one that was asked for later can need one that was asked for earlier */
		if (!await compile(['-fomit-frame-pointer', '-std=gnu17', ...mainFirst.map((o) => `${o.base}.o`), '-L.', `-L${SYSROOT}/lib`,
			...libraries.slice().reverse().map((l) => `-loccam_${l}`), '-loccam_forall', `${SYSROOT}/lib/rtsmain.o`, '-lkrocif', '-lccsp', '-lm', ...ldflags,
			...EXPORTS.map((s) => `-Wl,--export=${s}`), '-Wl,-z,stack-size=1048576', '-Wl,--fatal-warnings',
			...(options.debug ? [] : ['-Wl,--strip-debug']),
			...(maxMemory > 0 ? [`-Wl,--max-memory=${maxMemory * 16 * WASM_PAGE}`] : []),
			'-o', out])) {
			return result;
		}
		//}}}

		let wasm = dir;

		for (const part of out.split('/')) {
			wasm = wasm && wasm[part];
		}
		if (!(wasm instanceof Uint8Array)) {
			result.diagnostics.push({ severity: 'error', file: normalise(main), line: 0, message: 'the linker wrote no program' });
			return result;
		}
		result.ok = true;
		result.wasm = wasm;
		return result;
	}
	//}}}

	return { build };
}
//}}}

export { Dir, File };
