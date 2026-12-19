/*
 *	razor-rt.js -- Razor WebAssembly host: the run-time core
 *	Copyright (C) 2026 The Razor developers
 *
 *	Loads a Razor WebAssembly module (an occam program compiled for the
 *	wasm32 target and linked with the CCSP kernel) and drives it: a WASI
 *	preview1 shim, the "razor" import module with its plug-ins, the run
 *	loop, standard input, program exit.  Everything that depends on
 *	where the program runs (node, a browser page) comes from a binding
 *	object: see razor-node.mjs and razor-web.js.
 *
 *	The files of this directory that a browser loads follow one
 *	convention, so that razor-pack.mjs can put them into a single page:
 *	no import statement, and exactly one export, as the last line.
 *
 *	This program is free software; you can redistribute it and/or modify
 *	it under the terms of the GNU General Public License as published by
 *	the Free Software Foundation; either version 2 of the License, or
 *	(at your option) any later version.
 *
 *	This program is distributed in the hope that it will be useful,
 *	but WITHOUT ANY WARRANTY; without even the implied warranty of
 *	MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 *	GNU General Public License for more details.
 *
 *	You should have received a copy of the GNU General Public License
 *	along with this program; if not, write to the Free Software
 *	Foundation, Inc., 675 Mass Ave, Cambridge, MA 02139, USA.
 */

const RazorRuntime = (() => {

//{{{  constants
/* versions of the module interface (the razor_abi export, CCSP_WASM_ABI) this host can drive */
const KNOWN_ABI = [1];

/* what a module must export besides razor_abi */
const REQUIRED_EXPORTS = [
	['memory', 'memory'], ['razor_host_init', 'function'], ['razor_run', 'function'],
	['razor_wake_delay_us', 'function'], ['razor_event', 'function'], ['razor_waiting', 'function']
];

/* results of razor_run (CCSP_WASM_RUNNABLE, _SLEEP, _WAIT) */
const RUNNABLE = 0, SLEEP = 1, WAIT = 2;

/* length of one razor_run, in microseconds */
const SLICE_US = 10000;

/* event bits for razor_event (CCSP_WASM_EV_*) */
const EV = Object.freeze({ STDIN: 0x1, DOM: 0x2, FRAME: 0x4, ASYNC: 0x8, USER: 0x100 });

/* capability bits returned by the razor.host_caps import */
const CAP = Object.freeze({ DOM: 0x1, CANVAS: 0x2, FRAME: 0x4 });

/* exit statuses that the host decides itself */
const STATUS_FATAL = 134;	/* a trap, or any other exception out of the module */
const STATUS_NOLOAD = 126;	/* the module cannot be run by this host */

/* what the run loop has arranged for its next step */
const PLAN_NONE = 0, PLAN_SOON = 1, PLAN_TIMER = 2;

/* WASI preview1 */
const E = Object.freeze({
	SUCCESS: 0, ACCES: 2, AGAIN: 6, BADF: 8, EXIST: 20, INVAL: 28, IO: 29, ISDIR: 31,
	NOENT: 44, NOSYS: 52, NOTDIR: 54, NOTSUP: 58, ROFS: 69, SPIPE: 70
});
const FILETYPE_UNKNOWN = 0, FILETYPE_CHARACTER_DEVICE = 2, FILETYPE_DIRECTORY = 3, FILETYPE_REGULAR_FILE = 4;
const RIGHTS_ALL = 0x3fffffffn, RIGHTS_FD_SEEK = 0x4n, RIGHTS_FD_TELL = 0x20n, RIGHTS_FD_WRITE = 0x40n;
const FDFLAGS_NONBLOCK = 0x4;
const OFLAGS_CREAT = 0x1, OFLAGS_DIRECTORY = 0x2, OFLAGS_EXCL = 0x4, OFLAGS_TRUNC = 0x8;
const EVENTTYPE_CLOCK = 0, EVENTTYPE_FD_READ = 1, EVENTTYPE_FD_WRITE = 2;
const CLOCK_REALTIME = 0, CLOCK_MONOTONIC = 1, CLOCK_PROCESS_CPUTIME = 2, CLOCK_THREAD_CPUTIME = 3;
//}}}
//{{{  class ExitSignal, class LoadError
/*
 *	Thrown through the module's frames to end the program (proc_exit and
 *	everything else that ends it from inside a call).  Never visible
 *	outside this file.
 */
class ExitSignal {
	constructor(status) {
		this.status = status;
	}
}

/* the module (or a plug-in) cannot be used; the message says why */
class LoadError extends Error {
	constructor(message) {
		super(message);
		this.name = 'LoadError';
	}
}
//}}}
//{{{  function inspect(module)
/*
 *	Checks that MODULE (a WebAssembly.Module) has the shape of a Razor
 *	program and returns the names of the functions it imports, as
 *	{ wasi: [...], razor: [...] }.  Throws a LoadError otherwise.
 */
function inspect(module) {
	const exported = new Map(WebAssembly.Module.exports(module).map((e) => [e.name, e.kind]));
	const wasi = [], razor = [];

	if (exported.get('razor_abi') !== 'function') {
		throw new LoadError('not a Razor program (it does not export razor_abi)');
	}
	for (const [name, kind] of REQUIRED_EXPORTS) {
		if (exported.get(name) !== kind) {
			throw new LoadError(`not a Razor program this host can run (it does not export ${name})`);
		}
	}
	for (const imp of WebAssembly.Module.imports(module)) {
		if (imp.kind === 'function' && imp.module === 'wasi_snapshot_preview1') {
			wasi.push(imp.name);
		} else if (imp.kind === 'function' && imp.module === 'razor') {
			razor.push(imp.name);
		} else {
			throw new LoadError(`it imports the ${imp.kind} ${imp.module}.${imp.name}, which no Razor host provides`);
		}
	}
	return { wasi, razor };
}
//}}}
//{{{  function makeMemFs(files, H)
/*
 *	A read-only file system in memory, served as the preopened directory
 *	"/": the WASI file calls of a host that has no file system of its
 *	own (a browser page with embedded files).  FILES is an iterable of
 *	[path, Uint8Array]; H gives access to the module's memory.  With no
 *	files the directory is empty: a program that tries to write a file
 *	is then told "read-only file system" like one that has files.
 */
function makeMemFs(files, H) {
	const root = { dir: true, children: new Map(), parent: null, ino: 1 };
	let inodes = 1;
	const mtime = BigInt(Date.now()) * 1000000n;

	root.parent = root;
	for (const [path, data] of files || []) {
		let dir = root;
		const parts = String(path).split('/').filter((s) => s !== '' && s !== '.');

		if (parts.length === 0) {
			continue;
		}
		for (let i = 0; i < parts.length - 1; i++) {
			let next = dir.children.get(parts[i]);

			if (!next || !next.dir) {
				next = { dir: true, children: new Map(), parent: dir, ino: ++inodes };
				dir.children.set(parts[i], next);
			}
			dir = next;
		}
		dir.children.set(parts[parts.length - 1], { dir: false, data, ino: ++inodes });
	}

	/* open descriptors: 3 is the preopened root */
	const fds = new Map([[3, { node: root, pos: 0 }]]);
	let nextFd = 4;

	/* the node PATH names, looked up from directory DIR, or a WASI error number */
	const lookup = (dir, path) => {
		let node = dir;

		for (const part of path.split('/')) {
			if (part === '' || part === '.') {
				continue;
			}
			if (!node.dir) {
				return E.NOTDIR;
			}
			node = part === '..' ? node.parent : node.children.get(part);
			if (!node) {
				return E.NOENT;
			}
		}
		return node;
	};
	const filestat = (node, ptr) => {
		const v = H.dv();

		H.bytes(ptr, 64).fill(0);
		v.setBigUint64(ptr, 1n, true);
		v.setBigUint64(ptr + 8, BigInt(node.ino), true);
		v.setUint8(ptr + 16, node.dir ? FILETYPE_DIRECTORY : FILETYPE_REGULAR_FILE);
		v.setBigUint64(ptr + 24, 1n, true);
		v.setBigUint64(ptr + 32, BigInt(node.dir ? 0 : node.data.length), true);
		v.setBigUint64(ptr + 40, mtime, true);
		v.setBigUint64(ptr + 48, mtime, true);
		v.setBigUint64(ptr + 56, mtime, true);
		return E.SUCCESS;
	};
	/* copy from file F at position POS into the iovec array; the number of bytes copied */
	const readv = (f, pos, iovs, n) => {
		const data = f.node.data;
		let total = 0;

		for (let i = 0; i < n && pos < data.length; i++) {
			const p = H.dv().getUint32(iovs + 8 * i, true), l = H.dv().getUint32(iovs + 8 * i + 4, true);
			const k = Math.min(l, data.length - pos);

			H.bytes(p, k).set(data.subarray(pos, pos + k));
			pos += k;
			total += k;
		}
		return total;
	};
	const file = (fd) => {
		const f = fds.get(fd);

		return !f ? E.BADF : f.node.dir ? E.ISDIR : f;
	};
	const rofs = (fd) => (fds.has(fd) ? E.ROFS : E.BADF);

	return {
		fd_prestat_get(fd, ptr) {
			if (fd !== 3 || !fds.has(3)) {
				return E.BADF;
			}
			H.dv().setUint32(ptr, 0, true);
			H.dv().setUint32(ptr + 4, 1, true);
			return E.SUCCESS;
		},
		fd_prestat_dir_name(fd, ptr, len) {
			if (fd !== 3 || !fds.has(3)) {
				return E.BADF;
			}
			if (len > 0) {
				H.bytes(ptr, 1)[0] = 0x2f;
			}
			return E.SUCCESS;
		},
		path_open(dirfd, dirflags, pathPtr, pathLen, oflags, rightsBase, rightsInheriting, fdflags, fdPtr) {
			const d = fds.get(dirfd);

			if (!d) {
				return E.BADF;
			}
			if (!d.node.dir) {
				return E.NOTDIR;
			}

			const node = lookup(d.node, H.str(pathPtr, pathLen));

			if (node === E.NOENT && (oflags & OFLAGS_CREAT)) {
				return E.ROFS;
			}
			if (typeof node === 'number') {
				return node;
			}
			if ((oflags & OFLAGS_CREAT) && (oflags & OFLAGS_EXCL)) {
				return E.EXIST;
			}
			if ((oflags & OFLAGS_DIRECTORY) && !node.dir) {
				return E.NOTDIR;
			}
			if ((oflags & OFLAGS_TRUNC) || (rightsBase & RIGHTS_FD_WRITE) !== 0n) {
				return node.dir ? E.ISDIR : E.ROFS;
			}
			fds.set(nextFd, { node, pos: 0 });
			H.dv().setUint32(fdPtr, nextFd++, true);
			return E.SUCCESS;
		},
		fd_close(fd) {
			return fds.delete(fd) ? E.SUCCESS : E.BADF;
		},
		fd_read(fd, iovs, n, nreadPtr) {
			const f = file(fd);

			if (typeof f === 'number') {
				return f;
			}

			const k = readv(f, f.pos, iovs, n);

			f.pos += k;
			H.dv().setUint32(nreadPtr, k, true);
			return E.SUCCESS;
		},
		fd_pread(fd, iovs, n, offset, nreadPtr) {
			const f = file(fd);

			if (typeof f === 'number') {
				return f;
			}
			H.dv().setUint32(nreadPtr, readv(f, Number(offset), iovs, n), true);
			return E.SUCCESS;
		},
		fd_seek(fd, offset, whence, newPtr) {
			const f = file(fd);

			if (typeof f === 'number') {
				return f;
			}

			const pos = Number(offset) + (whence === 0 ? 0 : whence === 1 ? f.pos : whence === 2 ? f.node.data.length : NaN);

			if (!(pos >= 0)) {
				return E.INVAL;
			}
			f.pos = pos;
			H.dv().setBigUint64(newPtr, BigInt(pos), true);
			return E.SUCCESS;
		},
		fd_tell(fd, ptr) {
			const f = file(fd);

			if (typeof f === 'number') {
				return f;
			}
			H.dv().setBigUint64(ptr, BigInt(f.pos), true);
			return E.SUCCESS;
		},
		fd_fdstat_get(fd, ptr) {
			const f = fds.get(fd);

			if (!f) {
				return E.BADF;
			}
			H.bytes(ptr, 24).fill(0);
			H.dv().setUint8(ptr, f.node.dir ? FILETYPE_DIRECTORY : FILETYPE_REGULAR_FILE);
			/*
			 * All rights, although nothing can be written: the C library
			 * asks for a subset of these, and an attempt to write then
			 * reaches path_open, which answers "read-only file system".
			 */
			H.dv().setBigUint64(ptr + 8, RIGHTS_ALL, true);
			H.dv().setBigUint64(ptr + 16, RIGHTS_ALL, true);
			return E.SUCCESS;
		},
		fd_fdstat_set_flags(fd) {
			return fds.has(fd) ? E.SUCCESS : E.BADF;
		},
		fd_filestat_get(fd, ptr) {
			const f = fds.get(fd);

			return f ? filestat(f.node, ptr) : E.BADF;
		},
		path_filestat_get(dirfd, flags, pathPtr, pathLen, ptr) {
			const d = fds.get(dirfd);

			if (!d) {
				return E.BADF;
			}

			const node = lookup(d.node, H.str(pathPtr, pathLen));

			return typeof node === 'number' ? node : filestat(node, ptr);
		},
		fd_readdir(fd, buf, bufLen, cookie, usedPtr) {
			const f = fds.get(fd);

			if (!f) {
				return E.BADF;
			}
			if (!f.node.dir) {
				return E.NOTDIR;
			}

			const entries = [['.', f.node], ['..', f.node.parent], ...f.node.children];
			let used = 0;

			for (let i = Number(cookie); i < entries.length && used < bufLen; i++) {
				const name = H.encode(entries[i][0]);
				const ent = new Uint8Array(24 + name.length), v = new DataView(ent.buffer);
				const k = Math.min(ent.length, bufLen - used);

				v.setBigUint64(0, BigInt(i + 1), true);
				v.setBigUint64(8, BigInt(entries[i][1].ino), true);
				v.setUint32(16, name.length, true);
				v.setUint8(20, entries[i][1].dir ? FILETYPE_DIRECTORY : FILETYPE_REGULAR_FILE);
				ent.set(name, 24);
				/* an entry that does not fit is cut off: a full buffer tells the caller to come back */
				H.bytes(buf + used, k).set(ent.subarray(0, k));
				used += k;
			}
			H.dv().setUint32(usedPtr, used, true);
			return E.SUCCESS;
		},
		fd_renumber(from, to) {
			const f = fds.get(from);

			if (!f || !fds.has(to) || from === 3 || to === 3) {
				return E.BADF;
			}
			fds.set(to, f);
			fds.delete(from);
			return E.SUCCESS;
		},
		path_readlink(dirfd, pathPtr, pathLen) {
			const d = fds.get(dirfd);

			if (!d) {
				return E.BADF;
			}

			const node = lookup(d.node, H.str(pathPtr, pathLen));

			return typeof node === 'number' ? node : E.INVAL;
		},
		fd_advise: (fd) => (fds.has(fd) ? E.SUCCESS : E.BADF),
		fd_sync: (fd) => (fds.has(fd) ? E.SUCCESS : E.BADF),
		fd_datasync: (fd) => (fds.has(fd) ? E.SUCCESS : E.BADF),
		fd_fdstat_set_rights: (fd) => (fds.has(fd) ? E.SUCCESS : E.BADF),
		/* nothing is ever open for writing */
		fd_write: () => E.BADF,
		fd_pwrite: () => E.BADF,
		fd_allocate: rofs,
		fd_filestat_set_size: rofs,
		fd_filestat_set_times: rofs,
		path_create_directory: rofs,
		path_filestat_set_times: rofs,
		path_link: rofs,
		path_remove_directory: rofs,
		path_rename: rofs,
		path_symlink: (ptr, len, fd) => rofs(fd),
		path_unlink_file: rofs
	};
}
//}}}
//{{{  async function load(source, options)
/*
 *	Compiles (when SOURCE is not a WebAssembly.Module already) and
 *	instantiates a Razor module, checks that this host can drive it and
 *	returns the object that controls it; rt.start () then boots the
 *	program and runs it from the host's event loop.  Rejects with a
 *	LoadError when the module cannot be run.
 *
 *	options.binding (required): the environment.  schedule, write and
 *	exit are required; razor-node.mjs and razor-web.js are the two
 *	bindings there are.
 *
 *	    kind, host          a name for the environment, and what plug-ins
 *	                        find in rt.host (default { kind })
 *	    args, env           the program's arguments (the first is its
 *	                        name) and environment
 *	    files               [[path, Uint8Array]...] for the read-only
 *	                        file system under "/", when there is no wasi
 *	    wasi                the WASI functions of a real file system
 *	                        (node:wasi); fds 0-2, clocks, poll, arguments
 *	                        and exit stay with this file
 *	    schedule (fn)       call fn soon, after the environment's own
 *	                        events have had their turn
 *	    timerFloorUs        delays below this are not worth a timer
 *	    setTimer (fn, ms), clearTimer (t), now (), clockResolutionNs
 *	                        time; setTimeout and performance.now by default
 *	    write (fd, bytes)   output to fd 1 or 2; 0, or a WASI error number
 *	    isTerminal (fd), fileType (fd)
 *	                        what fds 0-2 are (a WASI file type)
 *	    stdinActivate ()    the program polled standard input for the
 *	                        first time (its keyboard process, or C code):
 *	                        from now on input is to be pushed
 *	                        (rt.stdin.push, rt.stdin.end), at the latest
 *	                        once something waits for it (EV.STDIN in
 *	                        what afterRun is told).  True: input never
 *	                        has to be waited for, fetch it with
 *	                        stdinRead when the program reads
 *	    stdinConsumed (n)   the program read input; n bytes are queued
 *	    stdinRead (max)     a read that cannot be answered from the queue:
 *	                        block, and return up to max bytes, null at end
 *	                        of input, or nothing after pushing input.
 *	                        Without it such a read sees end of input
 *	    stdinPoll (ms)      C code polls standard input with a time limit
 *	                        (0: it only asks) and nothing is queued: push
 *	                        the input that is there or arrives within ms
 *	                        milliseconds (or the end), and return when
 *	                        there is some or the time is up.  Without it
 *	                        the time is waited out
 *	    sleep (ms)          block; without it the time is waited out
 *	    instantiated (i)    the instance exists (before anything runs)
 *	    afterRun (status, waiting)
 *	                        after each razor_run: its result, and the
 *	                        events that parked processes wait for
 *	    exit (status, fatal)
 *	                        the program has ended; fatal: not by itself
 *
 *	options.plugins: array of plug-in factories, or of { file, factory },
 *	in order of precedence.  A factory is called once, before the module
 *	is instantiated, with the runtime (what is called api below, and
 *	addCaps), and returns { name, caps, imports, start, exit, afterRun },
 *	of which only imports is required: the functions of the "razor"
 *	import module it provides.  A plug-in is used when the module
 *	imports at least one of them.  tests/razor-plugin-test.js is an
 *	example.
 */
async function load(source, options = {}) {
	const binding = options.binding;

	if (!binding || typeof binding.schedule !== 'function' || typeof binding.write !== 'function' || typeof binding.exit !== 'function') {
		throw new TypeError('RazorRuntime.load: the binding must have schedule, write and exit');
	}

	//{{{  state
	let memory = null, x = null;		/* the instance's memory and exports */
	let u8 = null, dv = null;		/* views of the memory; see U8 () */
	let depth = 0;				/* calls into the module that are on the stack now */
	let unwinding = null;			/* the exception that is on its way out of the module */
	let dead = false, finished = false, exitStatus = null, exitFatal = false;
	let initialised = false, earlyEvents = 0;
	let runRequested = false;		/* an event arrived since the last run started */
	let plan = PLAN_NONE, planGen = 0, timer = null;
	const lastByte = [10, 10, 10];		/* the last byte written to each of fds 1 and 2 */
	let lastFd = 2;				/* and which of the two was written to last */
	let stdinWarned = false;
	let resolveDone;

	const done = new Promise((resolve) => {
		resolveDone = resolve;
	});
	const timerFloorUs = binding.timerFloorUs ?? 5000;
	const setTimer = binding.setTimer || ((fn, ms) => setTimeout(fn, ms));
	const clearTimer = binding.clearTimer || ((t) => clearTimeout(t));
	const monotonic = binding.now || (() => performance.now());
	const started = monotonic();
	const encoder = new TextEncoder(), decoder = new TextDecoder();
	const stats = { runs: 0, events: 0, nestedEvents: 0, soon: 0, timers: 0 };
	const stdFlags = [0, 0, 0];		/* fdflags set on fds 0-2 */
	const stdin = { chunks: [], offset: 0, size: 0, eof: false, active: false, direct: false };
	const plugins = [];			/* the activated plug-ins */
	//}}}
	//{{{  memory access
	/*
	 * A view of the memory is detached when the memory grows (writes
	 * through it are then silently ignored), and it can grow during
	 * any call into the module: every use goes through these.
	 */
	const U8 = () => (u8.buffer === memory.buffer ? u8 : (dv = new DataView(memory.buffer), u8 = new Uint8Array(memory.buffer)));
	const DV = () => (dv.buffer === memory.buffer ? dv : (u8 = new Uint8Array(memory.buffer), dv = new DataView(memory.buffer)));
	const bytes = (ptr, len) => {
		const b = U8();

		ptr >>>= 0;
		len >>>= 0;
		if (ptr + len > b.length) {
			throw new RangeError(`memory access out of bounds (${len} bytes at ${ptr})`);
		}
		return b.subarray(ptr, ptr + len);
	};
	const str = (ptr, len) => decoder.decode(bytes(ptr, len));
	const H = { dv: DV, bytes, str, encode: (s) => encoder.encode(s) };
	//}}}
	//{{{  diagnostics
	/*
	 * A line of the host's own on the program's standard error.  It
	 * starts a line also when the program left one unfinished; with
	 * both outputs on a terminal that is taken to be the same terminal.
	 */
	const diag = (text) => {
		const shared = typeof binding.isTerminal === 'function' && binding.isTerminal(1) && binding.isTerminal(2);
		const line = encoder.encode((lastByte[shared ? lastFd : 2] === 10 ? '' : '\n') + 'razor: ' + text + '\n');

		lastByte[2] = 10;
		lastFd = 2;
		try {
			binding.write(2, line);
		} catch (e) {
			if (e instanceof ExitSignal) {
				throw e;
			}
			/* nowhere left to say it */
		}
	};
	//}}}
	//{{{  the module and its imports
	let module;

	try {
		module = source instanceof WebAssembly.Module ? source : await WebAssembly.compile(source);
	} catch (e) {
		throw new LoadError('not a WebAssembly module (' + e.message + ')');
	}

	const { wasi: wasiNeeded, razor: razorNeeded } = inspect(module);
	//}}}
	//{{{  calls into the module
	/*
	 * Every call into the module goes through here.  The program can
	 * exit (proc_exit throws an ExitSignal) or trap inside any of them.
	 * Only the outermost call ends the program: razor_event may be
	 * called while razor_run is on the stack (by a plug-in function
	 * that the program called), and then the exception has to go on
	 * through the frames of razor_run as well.
	 */
	const call = (name, arg) => {
		let result, failure = null;

		if (dead || unwinding !== null) {
			return undefined;
		}
		depth++;
		try {
			result = arg === undefined ? x[name]() : x[name](arg);
		} catch (e) {
			if (unwinding === null) {
				unwinding = e;
			}
			if (depth > 1) {
				throw unwinding;
			}
			failure = unwinding;
			unwinding = null;
		} finally {
			depth--;
		}
		if (depth === 0 && unwinding !== null) {
			/*
			 * The exception was caught on its way out by something that
			 * should not have (a listener that a DOM method ran, say) and
			 * the module went on: its end takes effect now at the latest.
			 */
			failure = unwinding;
			unwinding = null;
		}
		if (failure !== null) {
			settle(failure);
			return undefined;
		}
		return result;
	};

	/* the program is over (FATAL: not by its own doing): tell everyone, once */
	const finish = (status, fatal = false) => {
		if (finished) {
			return;
		}
		finished = true;
		dead = true;
		exitStatus = status;
		exitFatal = fatal;
		planGen++;
		plan = PLAN_NONE;
		if (timer !== null) {
			clearTimer(timer);
			timer = null;
		}
		for (const p of plugins) {
			try {
				if (typeof p.object.exit === 'function') {
					p.object.exit(status);
				}
			} catch (e) {
				/* a plug-in's tidying up must not keep the program from ending */
			}
		}
		resolveDone(status);
		binding.exit(status, fatal);
	};

	/* what came out of the outermost call: an exit, or something that should not have happened */
	const settle = (failure) => {
		if (failure instanceof ExitSignal) {
			finish(failure.status);
			return;
		}
		/* from here on nothing can end the program in another way (a binding that cannot print the message, say) */
		dead = true;
		try {
			diag('fatal: ' + (failure && failure.message ? failure.message : String(failure)));
		} catch (e) {
			/* nowhere to say it */
		}
		finish(STATUS_FATAL, true);
	};

	/* end the program from host code, inside a call into the module or outside */
	const exit = (status) => {
		if (dead) {
			return;
		}
		if (depth > 0) {
			if (unwinding === null) {
				unwinding = new ExitSignal(status);
			}
			throw unwinding;
		}
		finish(status);
	};

	/*
	 * End the program because the host cannot go on (ERROR says why): as
	 * a trap does, with the message and the fatal status.  For what goes
	 * wrong where nothing can be thrown to the program: a timer or a
	 * listener of a plug-in, the embedder's own code.
	 */
	const fail = (error) => {
		if (dead) {
			return;
		}
		if (depth > 0) {
			if (unwinding === null) {
				unwinding = error;
			}
			throw unwinding;
		}
		settle(error);
	};

	/*
	 * After a call out of this file from inside the module (to the
	 * binding, to a plug-in): when the program ended meanwhile (an event
	 * was signalled and the program exited or trapped in it) and the
	 * exception did not arrive here, it goes on from here.
	 */
	const passOn = () => {
		if (unwinding !== null) {
			throw unwinding;
		}
	};
	//}}}
	//{{{  the run loop
	/*
	 * razor_run executes occam processes for one slice and says what
	 * the program needs next.  It is never re-entered and never called
	 * from inside an event: everything that wants the program to run
	 * sets runRequested and goes through soon ().
	 */
	const soon = () => {
		if (plan === PLAN_SOON) {
			return;
		}
		if (timer !== null) {
			clearTimer(timer);
			timer = null;
		}

		const gen = ++planGen;

		plan = PLAN_SOON;
		stats.soon++;
		binding.schedule(() => {
			if (gen === planGen) {
				slice();
			}
		});
	};

	const slice = () => {
		let status, waiting;

		plan = PLAN_NONE;
		timer = null;
		if (dead) {
			return;
		}
		if (depth > 0) {
			/* the module is running: whoever runs it plans the next slice */
			runRequested = true;
			return;
		}
		runRequested = false;
		stats.runs++;
		status = call('razor_run', SLICE_US);
		if (dead) {
			return;
		}
		waiting = call('razor_waiting');
		if (dead) {
			return;
		}
		try {
			if (typeof binding.afterRun === 'function') {
				binding.afterRun(status, waiting);
			}
			for (const p of plugins) {
				if (typeof p.object.afterRun === 'function') {
					p.object.afterRun(status, waiting);
				}
			}
		} catch (e) {
			settle(e);
			return;
		}
		if (dead) {
			return;
		}
		if (status === RUNNABLE || runRequested) {
			soon();
		} else if (status === SLEEP) {
			const us = call('razor_wake_delay_us');

			if (dead) {
				return;
			}
			if (!(us >= timerFloorUs)) {
				/* too short for a timer of this environment: come back at once and let the module look at the clock */
				soon();
			} else {
				const gen = ++planGen;

				plan = PLAN_TIMER;
				stats.timers++;
				/* the module is asked again when the timer fires: it may fire early or (in a hidden tab) very late */
				timer = setTimer(() => {
					if (gen === planGen) {
						slice();
					}
				}, Math.floor(us / 1000));
			}
		} else if (status !== WAIT) {
			settle(new Error('razor_run returned ' + status));
		}
		/* WAIT: nothing happens until an event */
	};

	/* the one way in which the host signals events to the program */
	const event = (mask) => {
		mask |= 0;
		if (dead || mask === 0) {
			return;
		}
		if (!initialised) {
			earlyEvents |= mask;
			return;
		}
		stats.events++;
		if (depth > 0) {
			stats.nestedEvents++;
		}
		call('razor_event', mask);
		runRequested = true;
		if (depth === 0 && !dead) {
			soon();
		}
	};
	//}}}
	//{{{  standard input
	/*
	 * A queue that the binding fills.  The program's keyboard process
	 * asks with a zero-timeout poll first and reads only what is there;
	 * the first poll of standard input (the keyboard's, or one of C
	 * code) tells the binding that it is in use.  The binding can answer
	 * that input never has to be waited for (a file): then nothing is
	 * queued ahead, and each read of the program fetches just what it
	 * asks for, as it would natively.
	 */
	const stdinPush = (data) => {
		if (dead || stdin.eof || data.length === 0) {
			return;
		}
		stdin.chunks.push(Uint8Array.from(data));
		stdin.size += data.length;
		event(EV.STDIN);
	};
	const stdinEnd = () => {
		if (dead || stdin.eof) {
			return;
		}
		stdin.eof = true;
		event(EV.STDIN);
	};
	const stdinActivate = () => {
		if (!stdin.active) {
			stdin.active = true;
			if (typeof binding.stdinActivate === 'function') {
				stdin.direct = binding.stdinActivate() === true && typeof binding.stdinRead === 'function';
				passOn();
			}
		}
	};
	/* move up to LEN queued bytes to PTR; the number moved */
	const stdinTake = (ptr, len) => {
		let n = 0;

		while (n < len && stdin.chunks.length > 0) {
			const c = stdin.chunks[0], k = Math.min(len - n, c.length - stdin.offset);

			bytes(ptr + n, k).set(c.subarray(stdin.offset, stdin.offset + k));
			n += k;
			stdin.offset += k;
			if (stdin.offset === c.length) {
				stdin.chunks.shift();
				stdin.offset = 0;
			}
		}
		stdin.size -= n;
		return n;
	};
	/*
	 * Something in the program reads input that is not queued: C code
	 * reading through stdio, which cannot be descheduled, or any read
	 * of a file.  A binding that can read on the spot does so, waiting
	 * if it has to, for at most MAX bytes (what the program asked for:
	 * the rest stays where it is for whoever reads next).  It returns
	 * the bytes, null at end of input, or nothing when it has queued
	 * input itself meanwhile.  The other bindings report end of input
	 * for this once.  False when there is still nothing.
	 */
	const stdinBlock = (max) => {
		if (typeof binding.stdinRead === 'function') {
			const data = binding.stdinRead(max);

			passOn();
			if (data === null) {
				stdin.eof = true;
			} else if (data.length > 0) {
				stdin.chunks.push(Uint8Array.from(data));
				stdin.size += data.length;
			}
			return true;
		}
		if (!stdinWarned) {
			stdinWarned = true;
			diag('this host cannot wait inside a read of standard input: the read sees end of input');
		}
		return false;
	};
	//}}}
	//{{{  WASI: fds 0-2, clocks, poll, arguments, exit
	const args = (binding.args || ['razor']).map((s) => encoder.encode(String(s)));
	const environ = Object.entries(binding.env || {}).filter(([, v]) => v !== undefined).map(([k, v]) => encoder.encode(k + '=' + v));

	const sizesGet = (list, countPtr, sizePtr) => {
		DV().setUint32(countPtr, list.length, true);
		DV().setUint32(sizePtr, list.reduce((n, s) => n + s.length + 1, 0), true);
		return E.SUCCESS;
	};
	const stringsGet = (list, vecPtr, bufPtr) => {
		for (const s of list) {
			DV().setUint32(vecPtr, bufPtr, true);
			vecPtr += 4;
			bytes(bufPtr, s.length + 1).set(s);
			U8()[bufPtr + s.length] = 0;
			bufPtr += s.length + 1;
		}
		return E.SUCCESS;
	};
	const stdFiletype = (fd) => {
		if (binding.isTerminal && binding.isTerminal(fd)) {
			return FILETYPE_CHARACTER_DEVICE;
		}
		return typeof binding.fileType === 'function' ? binding.fileType(fd) : FILETYPE_UNKNOWN;
	};
	const sleepSync = (ms) => {
		if (!(ms > 0)) {
			return;
		}
		if (typeof binding.sleep === 'function') {
			binding.sleep(ms);
			passOn();
		} else {
			/* nothing can block here: wait the time out, which is at least what the caller asked for */
			for (const end = monotonic() + ms; monotonic() < end;) {
				continue;
			}
		}
	};
	/* nanoseconds of clock ID as a number, or null */
	const clockNs = (id) => {
		switch (id) {
		case CLOCK_REALTIME:
			return Date.now() * 1e6;
		case CLOCK_MONOTONIC:
			return monotonic() * 1e6;
		case CLOCK_PROCESS_CPUTIME:
		case CLOCK_THREAD_CPUTIME:
			return (monotonic() - started) * 1e6;
		}
		return null;
	};

	/* the calls that never touch a file system, and fds 0-2 of the others */
	const core = {
		args_sizes_get: (countPtr, sizePtr) => sizesGet(args, countPtr, sizePtr),
		args_get: (vecPtr, bufPtr) => stringsGet(args, vecPtr, bufPtr),
		environ_sizes_get: (countPtr, sizePtr) => sizesGet(environ, countPtr, sizePtr),
		environ_get: (vecPtr, bufPtr) => stringsGet(environ, vecPtr, bufPtr),
		clock_time_get(id, precision, ptr) {
			const v = DV();

			if (id === CLOCK_REALTIME) {
				v.setBigUint64(ptr, BigInt(Date.now()) * 1000000n, true);
				return E.SUCCESS;
			}

			const ns = clockNs(id);

			if (ns === null) {
				return E.INVAL;
			}
			v.setUint32(ptr, ns % 4294967296, true);
			v.setUint32(ptr + 4, ns / 4294967296, true);
			return E.SUCCESS;
		},
		clock_res_get(id, ptr) {
			if (clockNs(id) === null) {
				return E.INVAL;
			}
			DV().setBigUint64(ptr, id === CLOCK_REALTIME ? 1000000n : BigInt(binding.clockResolutionNs ?? 1000), true);
			return E.SUCCESS;
		},
		random_get(ptr, len) {
			for (let done = 0; done < len; done += 65536) {
				const part = bytes(ptr + done, Math.min(65536, len - done));

				if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
					globalThis.crypto.getRandomValues(part);
				} else {
					for (let i = 0; i < part.length; i++) {
						part[i] = Math.random() * 256;
					}
				}
			}
			return E.SUCCESS;
		},
		sched_yield: () => E.SUCCESS,
		proc_exit(status) {
			throw (unwinding = new ExitSignal(status));
		},
		/*
		 * The host never blocks in the middle of the program on behalf
		 * of the scheduler: the program's keyboard code polls with a
		 * zero timeout and parks itself.  A poll that has to wait comes
		 * from C code that wants to block, and it does.  Input can only
		 * be pushed while the program is back in the host, so while C
		 * code waits for standard input with a time limit, a binding
		 * that can look at the descriptor itself (stdinPoll) does so,
		 * and the poll sees input as it would natively.  Without one,
		 * the poll sees only input that was queued before it, and the
		 * time is waited out.
		 */
		poll_oneoff(inPtr, outPtr, nsubs, neventsPtr) {
			const ready = [];
			let timeout = Infinity, clock = -1, wantsStdin = false;
			/* the subscriptions to fd 0 are ready */
			const stdinReady = () => {
				for (let i = 0; i < nsubs; i++) {
					const s = inPtr + 48 * i;

					if (DV().getUint8(s + 8) === EVENTTYPE_FD_READ && DV().getUint32(s + 16, true) === 0) {
						ready.push({ i, tag: EVENTTYPE_FD_READ, nbytes: stdin.size, hangup: stdin.eof && stdin.size === 0 });
					}
				}
			};

			if (nsubs === 0) {
				return E.INVAL;
			}
			for (let i = 0; i < nsubs; i++) {
				const s = inPtr + 48 * i, tag = DV().getUint8(s + 8);

				if (tag === EVENTTYPE_CLOCK) {
					const id = DV().getUint32(s + 16, true), now = clockNs(id);
					let ms;

					if (now === null) {
						ready.push({ i, tag, error: E.INVAL });
						continue;
					}
					ms = Number(DV().getBigUint64(s + 24, true)) / 1e6;
					if (DV().getUint16(s + 40, true) & 1) {
						ms -= now / 1e6;
					}
					if (ms < timeout) {
						timeout = ms;
						clock = i;
					}
				} else if (tag === EVENTTYPE_FD_READ) {
					const fd = DV().getUint32(s + 16, true);

					if (fd !== 0) {
						/* files are always ready */
						ready.push({ i, tag, nbytes: 0 });
					} else {
						stdinActivate();
						wantsStdin = true;
						if (stdin.size > 0 || stdin.eof || stdin.direct) {
							ready.push({ i, tag, nbytes: stdin.size, hangup: stdin.eof && stdin.size === 0 });
						}
					}
				} else if (tag === EVENTTYPE_FD_WRITE) {
					ready.push({ i, tag, nbytes: 0 });
				} else {
					ready.push({ i, tag, error: E.INVAL });
				}
			}
			if (ready.length === 0 && clock < 0 && wantsStdin) {
				/* a wait for input without a time limit: until one byte is there (or the end) */
				stdinBlock(1);
				stdinReady();
			} else if (ready.length === 0 && clock >= 0 && wantsStdin && typeof binding.stdinPoll === 'function') {
				/* a wait for input with a time limit (or a look): until there is some, or the time is up */
				binding.stdinPoll(Math.max(0, timeout));
				passOn();
				if (stdin.size > 0 || stdin.eof) {
					stdinReady();
				}
			} else if (ready.length === 0 && clock >= 0) {
				sleepSync(timeout);
			}
			if (clock >= 0 && (ready.length === 0 || timeout <= 0)) {
				ready.push({ i: clock, tag: EVENTTYPE_CLOCK });
			}
			ready.forEach((r, k) => {
				const e = outPtr + 32 * k;

				bytes(e, 32).fill(0);
				/* userdata */
				bytes(e, 8).set(bytes(inPtr + 48 * r.i, 8));
				DV().setUint16(e + 8, r.error || 0, true);
				DV().setUint8(e + 10, r.tag);
				if (r.nbytes !== undefined) {
					DV().setBigUint64(e + 16, BigInt(r.nbytes), true);
					DV().setUint16(e + 24, r.hangup ? 1 : 0, true);
				}
			});
			DV().setUint32(neventsPtr, ready.length, true);
			return E.SUCCESS;
		}
	};

	/* fds 0-2 belong to the host, whatever serves the files */
	const std = {
		fd_read(fd, iovs, n, nreadPtr) {
			let total = 0, room = 0;

			if (fd !== 0) {
				return E.BADF;
			}
			for (let i = 0; i < n; i++) {
				room += DV().getUint32(iovs + 8 * i + 4, true);
			}
			if (room > 0 && stdin.size === 0 && !stdin.eof) {
				if ((stdFlags[0] & FDFLAGS_NONBLOCK) && !stdin.direct) {
					return E.AGAIN;
				}
				stdinBlock(room);
			}
			for (let i = 0; i < n && stdin.size > 0; i++) {
				total += stdinTake(DV().getUint32(iovs + 8 * i, true), DV().getUint32(iovs + 8 * i + 4, true));
			}
			DV().setUint32(nreadPtr, total, true);
			if (total > 0 && typeof binding.stdinConsumed === 'function') {
				binding.stdinConsumed(stdin.size);
			}
			return E.SUCCESS;
		},
		fd_write(fd, iovs, n, nwrittenPtr) {
			const pieces = [];
			let total = 0, data, error;

			if (fd === 0) {
				return E.BADF;
			}
			for (let i = 0; i < n; i++) {
				const len = DV().getUint32(iovs + 8 * i + 4, true);

				if (len > 0) {
					pieces.push(bytes(DV().getUint32(iovs + 8 * i, true), len));
					total += len;
				}
			}
			if (total > 0) {
				/* one write for the whole call, as the C library's writev: a line stays in one piece */
				if (pieces.length === 1) {
					data = pieces[0];
				} else {
					let at = 0;

					data = new Uint8Array(total);
					for (const piece of pieces) {
						data.set(piece, at);
						at += piece.length;
					}
				}
				error = binding.write(fd, data);
				passOn();
				if (error) {
					return error;
				}
				lastByte[fd] = data[total - 1];
				lastFd = fd;
			}
			DV().setUint32(nwrittenPtr, total, true);
			return E.SUCCESS;
		},
		fd_fdstat_get(fd, ptr) {
			const type = stdFiletype(fd);
			/*
			 * The C library takes a descriptor for a terminal (and
			 * then flushes standard output at each line) only when it
			 * is a character device that cannot seek.
			 */
			const rights = binding.isTerminal && binding.isTerminal(fd) ? RIGHTS_ALL & ~(RIGHTS_FD_SEEK | RIGHTS_FD_TELL) : RIGHTS_ALL;

			bytes(ptr, 24).fill(0);
			DV().setUint8(ptr, type);
			DV().setUint16(ptr + 2, stdFlags[fd], true);
			DV().setBigUint64(ptr + 8, rights, true);
			DV().setBigUint64(ptr + 16, rights, true);
			return E.SUCCESS;
		},
		fd_fdstat_set_flags(fd, flags) {
			stdFlags[fd] = flags;
			return E.SUCCESS;
		},
		fd_filestat_get(fd, ptr) {
			bytes(ptr, 64).fill(0);
			DV().setUint8(ptr + 16, stdFiletype(fd));
			return E.SUCCESS;
		},
		fd_close: () => E.SUCCESS,
		fd_sync: () => E.SUCCESS,
		fd_datasync: () => E.SUCCESS,
		fd_advise: () => E.SUCCESS,
		fd_fdstat_set_rights: () => E.SUCCESS,
		fd_seek: () => E.SPIPE,
		fd_tell: () => E.SPIPE,
		fd_pread: () => E.SPIPE,
		fd_pwrite: () => E.SPIPE,
		fd_readdir: () => E.NOTDIR,
		fd_prestat_get: () => E.BADF,
		fd_prestat_dir_name: () => E.BADF,
		fd_renumber: () => E.NOTSUP,
		fd_allocate: () => E.INVAL,
		fd_filestat_set_size: () => E.INVAL,
		fd_filestat_set_times: () => E.INVAL
	};
	//}}}
	//{{{  the import object
	/* the file system: the binding's (node:wasi under node), or the embedded read-only one */
	const fs = binding.wasi || makeMemFs(binding.files, H);
	const wasiImports = {}, razorImports = {};

	for (const name of wasiNeeded) {
		const own = core[name], forStd = std[name], forFs = fs[name];

		if (own) {
			wasiImports[name] = own;
		} else if (forStd && name === 'fd_renumber') {
			wasiImports[name] = (from, to) => (from <= 2 || to <= 2 ? E.NOTSUP : forFs ? forFs(from, to) : E.NOSYS);
		} else if (forStd) {
			wasiImports[name] = (fd, ...rest) => (fd >>> 0 <= 2 ? forStd(fd, ...rest) : forFs ? forFs(fd, ...rest) : E.BADF);
		} else if (forFs) {
			wasiImports[name] = forFs;
		} else {
			wasiImports[name] = () => E.NOSYS;
		}
	}

	/* what plug-ins (and bindings) see of the runtime */
	const api = {
		EV, CAP,
		host: binding.host || { kind: binding.kind || 'unknown' },
		/* memory of the module: views are only valid until the module runs again */
		get memory() {
			return memory;
		},
		bytes,
		words(ptr, count) {
			bytes(ptr, 4 * count);
			return new Int32Array(memory.buffer, ptr >>> 0, count);
		},
		getBytes: (ptr, len) => bytes(ptr, len).slice(),
		setBytes: (ptr, data) => bytes(ptr, data.length).set(data),
		getI32: (ptr) => DV().getInt32(ptr >>> 0, true),
		getU32: (ptr) => DV().getUint32(ptr >>> 0, true),
		setI32: (ptr, value) => DV().setInt32(ptr >>> 0, value, true),
		getF32: (ptr) => DV().getFloat32(ptr >>> 0, true),
		setF32: (ptr, value) => DV().setFloat32(ptr >>> 0, value, true),
		getF64: (ptr) => DV().getFloat64(ptr >>> 0, true),
		setF64: (ptr, value) => DV().setFloat64(ptr >>> 0, value, true),
		/* UTF-8 text: out of the memory, and into a buffer of CAPACITY bytes (whole characters only; the bytes written) */
		getString: str,
		setString: (ptr, capacity, text) => encoder.encodeInto(String(text), bytes(ptr, capacity)).written,
		stringLength: (text) => encoder.encode(String(text)).length,
		event,
		waiting: () => (initialised ? call('razor_waiting') >>> 0 : 0),
		exit,
		fail,
		diag,
		/* whether E is the end of the program on its way out of the module: whoever catches it must throw it on */
		isUnwinding: (e) => unwinding !== null && e === unwinding,
		get dead() {
			return dead;
		},
		get status() {
			return exitStatus;
		},
		/* the program did not end by itself: it trapped, or the host could not go on */
		get fatal() {
			return exitFatal;
		}
	};

	for (const entry of options.plugins || []) {
		const factory = typeof entry === 'function' ? entry : entry.factory;
		const label = typeof entry === 'function' ? entry.name || 'plug-in' : entry.file;
		const record = { object: null, caps: 0, name: label };
		const facade = Object.create(api);
		let object, used = false;

		facade.addCaps = (bits) => {
			record.caps |= bits;
		};
		try {
			if (typeof factory !== 'function') {
				throw new TypeError('its default export is not a function');
			}
			object = factory(facade);
		} catch (e) {
			throw new LoadError(`plug-in ${label}: ${e.message}`);
		}
		if (!object || typeof object.imports !== 'object' || object.imports === null) {
			/* the plug-in has nothing for this host */
			continue;
		}
		for (const name of razorNeeded) {
			const fn = object.imports[name];

			if (name !== 'host_caps' && !(name in razorImports) && typeof fn === 'function') {
				razorImports[name] = (...a) => {
					const r = fn(...a);

					passOn();
					return r;
				};
				used = true;
			}
		}
		if (used) {
			record.object = object;
			record.name = object.name || label;
			plugins.push(record);
		}
	}
	for (const name of razorNeeded) {
		if (name === 'host_caps') {
			razorImports[name] = () => plugins.reduce((bits, p) => bits | p.caps | p.object.caps, 0);
		} else if (!(name in razorImports)) {
			razorImports[name] = () => {
				diag(`razor.${name} is not available in this host`);
				throw (unwinding = new ExitSignal(1));
			};
		}
	}
	//}}}
	//{{{  instantiate
	let instance;

	try {
		instance = await WebAssembly.instantiate(module, { wasi_snapshot_preview1: wasiImports, razor: razorImports });
	} catch (e) {
		throw new LoadError('cannot be instantiated (' + e.message + ')');
	}
	x = instance.exports;
	memory = x.memory;
	u8 = new Uint8Array(memory.buffer);
	dv = new DataView(memory.buffer);

	let abi;

	try {
		abi = x.razor_abi();
	} catch (e) {
		throw new LoadError('razor_abi failed (' + e.message + ')');
	}
	if (!KNOWN_ABI.includes(abi)) {
		throw new LoadError(`it was built for version ${abi} of the Razor host interface; this host knows version ${KNOWN_ABI.join(', ')}`);
	}
	if (typeof binding.instantiated === 'function') {
		binding.instantiated(instance);
	}
	//}}}

	/* the controlling object: what plug-ins see, and the embedder's part */
	const rt = Object.create(api);

	Object.assign(rt, {
		ABI: abi,
		binding,
		instance,
		module,
		stats,
		done,
		plugins: plugins.map((p) => p.name),
		stdin: {
			push: stdinPush,
			end: stdinEnd,
			get size() {
				return stdin.size;
			},
			get eof() {
				return stdin.eof;
			},
			get active() {
				return stdin.active;
			}
		},
		/* boot the program and keep it running from the host's event loop; resolves with the exit status */
		start() {
			let r;

			if (initialised || dead) {
				return done;
			}
			try {
				for (const p of plugins) {
					if (typeof p.object.start === 'function') {
						p.object.start();
					}
				}
			} catch (e) {
				settle(e);
				return done;
			}
			r = call('razor_host_init');
			if (dead) {
				return done;
			}
			if (r !== 0) {
				settle(new Error('razor_host_init failed (' + r + ')'));
				return done;
			}
			initialised = true;
			if (earlyEvents !== 0) {
				call('razor_event', earlyEvents);
				earlyEvents = 0;
			}
			if (!dead) {
				soon();
			}
			return done;
		}
	});
	return rt;
}
//}}}

return { load, inspect, LoadError, EV, CAP, KNOWN_ABI, SLICE_US, STATUS_FATAL, STATUS_NOLOAD };

})();

export default RazorRuntime;
