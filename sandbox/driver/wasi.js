// A small WASI (preview 1) host over an in-memory file system, enough to run
// command-line tools that read and write files: occ21, tranx86, ilibr.
// The same file runs in a browser, in a worker and under node; it has no
// dependencies and never blocks.

const E = { SUCCESS: 0, BADF: 8, EXIST: 20, INVAL: 28, ISDIR: 31, NOENT: 44, NOSYS: 52, NOTDIR: 54, NOTEMPTY: 55, SPIPE: 70 };
const FILETYPE = { CHARACTER: 2, DIRECTORY: 3, REGULAR: 4 };
const O = { CREAT: 1, DIRECTORY: 2, EXCL: 4, TRUNC: 8 };
const FDFLAG_APPEND = 1;
const RIGHTS_ALL = 0x1fffffffn;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
let nextIno = 1;

//{{{  the file system
export class File {
	constructor(data = new Uint8Array(0)) {
		this.buffer = typeof data === 'string' ? encoder.encode(data) : data;
		this.size = this.buffer.length;
		this.ino = nextIno++;
		this.mtime = Date.now();
	}
	get data() {
		return this.buffer.subarray(0, this.size);
	}
	get text() {
		return decoder.decode(this.data);
	}
	truncate(size) {
		this.reserve(size);
		if (size > this.size) {
			this.buffer.fill(0, this.size, size);
		}
		this.size = size;
		this.mtime = Date.now();
	}
	reserve(size) {
		if (size > this.buffer.length) {
			const grown = new Uint8Array(Math.max(size, this.buffer.length * 2, 1024));

			grown.set(this.buffer.subarray(0, this.size));
			this.buffer = grown;
		}
	}
	write(bytes, at) {
		this.reserve(at + bytes.length);
		if (at > this.size) {
			this.buffer.fill(0, this.size, at);
		}
		this.buffer.set(bytes, at);
		this.size = Math.max(this.size, at + bytes.length);
		this.mtime = Date.now();
	}
}

export class Dir {
	constructor() {
		this.entries = new Map();
		this.ino = nextIno++;
		this.mtime = Date.now();
	}
	/* the node at PATH ("a/b/c", from this directory), or null */
	find(path) {
		let node = this;

		for (const part of split(path)) {
			if (!(node instanceof Dir)) {
				return null;
			}
			node = node.entries.get(part);
			if (node === undefined) {
				return null;
			}
		}
		return node;
	}
	/* the directory at PATH, made (with those above it) if it is not there */
	mkdirs(path) {
		let node = this;

		for (const part of split(path)) {
			let next = node.entries.get(part);

			if (next === undefined) {
				next = new Dir();
				node.entries.set(part, next);
			} else if (!(next instanceof Dir)) {
				throw new Error(`${path}: ${part} is a file`);
			}
			node = next;
		}
		return node;
	}
	/* put a file with CONTENT (text or bytes, or a File) at PATH */
	put(path, content) {
		const parts = split(path), name = parts.pop();
		const file = content instanceof File ? content : new File(content);

		this.mkdirs(parts.join('/')).entries.set(name, file);
		return file;
	}
	remove(path) {
		const parts = split(path), name = parts.pop();
		const dir = this.find(parts.join('/'));

		return dir instanceof Dir && dir.entries.delete(name);
	}
	/* every file below this directory: [path, File] */
	*files(prefix = '') {
		for (const [name, node] of this.entries) {
			if (node instanceof Dir) {
				yield* node.files(prefix + name + '/');
			} else {
				yield [prefix + name, node];
			}
		}
	}
}

/* the parts of a path, with "." and "" left out and ".." taken ("a/../b" is "b"); ".." at the start stays there */
function split(path) {
	const parts = [];

	for (const part of path.split('/')) {
		if (part === '' || part === '.') {
			continue;
		}
		if (part === '..') {
			parts.pop();
		} else {
			parts.push(part);
		}
	}
	return parts;
}
//}}}

export class Exit extends Error {
	constructor(code) {
		super(`exit ${code}`);
		this.code = code;
	}
}

//{{{  run (module, options)
/*
 * Run the command MODULE (a WebAssembly.Module with a _start) to its end.
 *
 *   args     its arguments, the name of the program first
 *   env      { NAME: value }
 *   root     the Dir that the program sees as "/", which is also its
 *            current directory (a WASI program has no other: the C
 *            library takes "x" and "/x" for the same file)
 *   trace    (text) => void, told every path that the program looks up
 *
 * Gives { code, stdout, stderr } (texts); code is 134 when the program
 * trapped, and stderr then says how.
 */
export async function run(module, { args = [], env = {}, root, trace = null }) {
	const out = { 1: [], 2: [] };
	/* open files: { node, pos, append } for a file; { node, preopen } for a directory; { stream } for the standard streams */
	const fds = new Map([[0, { stream: 0 }], [1, { stream: 1 }], [2, { stream: 2 }],
		[3, { node: root, preopen: '/' }]]);
	let nextFd = 4;
	let memory = null;
	const view = () => new DataView(memory.buffer);
	const bytes = (ptr, len) => new Uint8Array(memory.buffer, ptr, len);
	const string = (ptr, len) => decoder.decode(bytes(ptr, len));
	const strings = (list) => list.map((s) => encoder.encode(s + '\0'));
	const argv = strings(args), environ = strings(Object.entries(env).map(([k, v]) => `${k}=${v}`));
	const now = () => BigInt(Math.round((typeof performance !== 'undefined' ? performance.timeOrigin + performance.now() : Date.now()) * 1e6));

	/* the directory and the last name of PATH as seen from the directory of FD */
	const locate = (fd, ptr, len) => {
		const dir = fds.get(fd);

		if (!dir || !(dir.node instanceof Dir)) {
			return { errno: E.BADF };
		}

		let path = string(ptr, len), start = dir.node;

		if (trace) {
			trace(`${fd} ${dir.preopen || ''} ${path}`);
		}

		if (path.startsWith('/')) {
			start = root;
		}

		const parts = split(path), name = parts.pop();
		const parent = start.find(parts.join('/'));

		if (!(parent instanceof Dir)) {
			return { errno: parent === null ? E.NOENT : E.NOTDIR };
		}
		if (name === undefined) {
			return { parent: null, name: null, node: start };
		}
		return { parent, name, node: parent.entries.get(name) || null };
	};
	const putLists = (list, ptrs, buf) => {
		const v = view();

		for (const item of list) {
			v.setUint32(ptrs, buf, true);
			bytes(buf, item.length).set(item);
			ptrs += 4;
			buf += item.length;
		}
		return E.SUCCESS;
	};
	const putSizes = (list, countPtr, sizePtr) => {
		const v = view();

		v.setUint32(countPtr, list.length, true);
		v.setUint32(sizePtr, list.reduce((n, item) => n + item.length, 0), true);
		return E.SUCCESS;
	};
	const filestat = (ptr, node) => {
		const v = view();

		bytes(ptr, 64).fill(0);
		v.setBigUint64(ptr + 8, BigInt(node ? node.ino : 0), true);
		v.setUint8(ptr + 16, node instanceof Dir ? FILETYPE.DIRECTORY : node ? FILETYPE.REGULAR : FILETYPE.CHARACTER);
		v.setBigUint64(ptr + 24, 1n, true);
		v.setBigUint64(ptr + 32, BigInt(node instanceof File ? node.size : 0), true);

		const time = BigInt(node ? node.mtime : Date.now()) * 1000000n;

		v.setBigUint64(ptr + 40, time, true);
		v.setBigUint64(ptr + 48, time, true);
		v.setBigUint64(ptr + 56, time, true);
		return E.SUCCESS;
	};
	const iovecs = (ptr, count) => {
		const v = view(), list = [];

		for (let i = 0; i < count; i++) {
			list.push([v.getUint32(ptr + 8 * i, true), v.getUint32(ptr + 8 * i + 4, true)]);
		}
		return list;
	};
	const readAt = (f, at, iovs, iovsLen, donePtr) => {
		let done = 0;

		for (const [buf, len] of iovecs(iovs, iovsLen)) {
			const n = Math.max(0, Math.min(len, f.node.size - at));

			bytes(buf, n).set(f.node.buffer.subarray(at, at + n));
			at += n;
			done += n;
			if (n < len) {
				break;
			}
		}
		view().setUint32(donePtr, done, true);
		return done;
	};
	const writeAt = (f, at, iovs, iovsLen, donePtr) => {
		let done = 0;

		for (const [buf, len] of iovecs(iovs, iovsLen)) {
			/* a copy: writing can grow the file, never the program's memory, but the view must not be kept */
			f.node.write(bytes(buf, len), at);
			at += len;
			done += len;
		}
		view().setUint32(donePtr, done, true);
		return done;
	};

	const wasi = {
		args_get: (ptrs, buf) => putLists(argv, ptrs, buf),
		args_sizes_get: (count, size) => putSizes(argv, count, size),
		environ_get: (ptrs, buf) => putLists(environ, ptrs, buf),
		environ_sizes_get: (count, size) => putSizes(environ, count, size),
		clock_res_get(id, ptr) {
			view().setBigUint64(ptr, 1000n, true);
			return E.SUCCESS;
		},
		clock_time_get(id, precision, ptr) {
			view().setBigUint64(ptr, now(), true);
			return E.SUCCESS;
		},
		random_get(ptr, len) {
			for (let i = 0; i < len; i += 65536) {
				crypto.getRandomValues(bytes(ptr + i, Math.min(65536, len - i)));
			}
			return E.SUCCESS;
		},
		sched_yield: () => E.SUCCESS,
		proc_exit(code) {
			throw new Exit(code);
		},
		fd_close(fd) {
			return fds.delete(fd) ? E.SUCCESS : E.BADF;
		},
		fd_fdstat_get(fd, ptr) {
			const f = fds.get(fd);

			if (!f) {
				return E.BADF;
			}

			const v = view();

			bytes(ptr, 24).fill(0);
			v.setUint8(ptr, f.stream !== undefined ? FILETYPE.CHARACTER : f.node instanceof Dir ? FILETYPE.DIRECTORY : FILETYPE.REGULAR);
			v.setUint16(ptr + 2, f.append ? FDFLAG_APPEND : 0, true);
			v.setBigUint64(ptr + 8, RIGHTS_ALL, true);
			v.setBigUint64(ptr + 16, RIGHTS_ALL, true);
			return E.SUCCESS;
		},
		fd_fdstat_set_flags(fd, flags) {
			const f = fds.get(fd);

			if (!f) {
				return E.BADF;
			}
			f.append = !!(flags & FDFLAG_APPEND);
			return E.SUCCESS;
		},
		fd_filestat_get(fd, ptr) {
			const f = fds.get(fd);

			return f ? filestat(ptr, f.node || null) : E.BADF;
		},
		fd_filestat_set_size(fd, size) {
			const f = fds.get(fd);

			if (!f || !(f.node instanceof File)) {
				return E.BADF;
			}
			f.node.truncate(Number(size));
			return E.SUCCESS;
		},
		fd_prestat_get(fd, ptr) {
			const f = fds.get(fd);

			if (!f || f.preopen === undefined) {
				return E.BADF;
			}
			view().setUint8(ptr, 0);
			view().setUint32(ptr + 4, encoder.encode(f.preopen).length, true);
			return E.SUCCESS;
		},
		fd_prestat_dir_name(fd, ptr, len) {
			const f = fds.get(fd);

			if (!f || f.preopen === undefined) {
				return E.BADF;
			}
			bytes(ptr, len).set(encoder.encode(f.preopen).subarray(0, len));
			return E.SUCCESS;
		},
		fd_read(fd, iovs, iovsLen, donePtr) {
			const f = fds.get(fd);

			if (!f) {
				return E.BADF;
			}
			if (f.stream !== undefined) {
				/* standard input is at its end */
				view().setUint32(donePtr, 0, true);
				return E.SUCCESS;
			}
			if (!(f.node instanceof File)) {
				return E.ISDIR;
			}
			f.pos += readAt(f, f.pos, iovs, iovsLen, donePtr);
			return E.SUCCESS;
		},
		fd_pread(fd, iovs, iovsLen, offset, donePtr) {
			const f = fds.get(fd);

			if (!f || !(f.node instanceof File)) {
				return E.BADF;
			}
			readAt(f, Number(offset), iovs, iovsLen, donePtr);
			return E.SUCCESS;
		},
		fd_write(fd, iovs, iovsLen, donePtr) {
			const f = fds.get(fd);

			if (!f) {
				return E.BADF;
			}
			if (f.stream !== undefined) {
				let done = 0;

				for (const [buf, len] of iovecs(iovs, iovsLen)) {
					if (out[f.stream]) {
						out[f.stream].push(bytes(buf, len).slice());
					}
					done += len;
				}
				view().setUint32(donePtr, done, true);
				return E.SUCCESS;
			}
			if (!(f.node instanceof File)) {
				return E.ISDIR;
			}
			if (f.append) {
				f.pos = f.node.size;
			}
			f.pos += writeAt(f, f.pos, iovs, iovsLen, donePtr);
			return E.SUCCESS;
		},
		fd_pwrite(fd, iovs, iovsLen, offset, donePtr) {
			const f = fds.get(fd);

			if (!f || !(f.node instanceof File)) {
				return E.BADF;
			}
			writeAt(f, Number(offset), iovs, iovsLen, donePtr);
			return E.SUCCESS;
		},
		fd_seek(fd, offset, whence, ptr) {
			const f = fds.get(fd);

			if (!f) {
				return E.BADF;
			}
			if (!(f.node instanceof File)) {
				return E.SPIPE;
			}

			const to = Number(offset) + (whence === 0 ? 0 : whence === 1 ? f.pos : f.node.size);

			if (to < 0) {
				return E.INVAL;
			}
			f.pos = to;
			view().setBigUint64(ptr, BigInt(to), true);
			return E.SUCCESS;
		},
		fd_tell(fd, ptr) {
			const f = fds.get(fd);

			if (!f || !(f.node instanceof File)) {
				return E.BADF;
			}
			view().setBigUint64(ptr, BigInt(f.pos), true);
			return E.SUCCESS;
		},
		fd_readdir(fd, buf, len, cookie, usedPtr) {
			const f = fds.get(fd);

			if (!f || !(f.node instanceof Dir)) {
				return E.BADF;
			}

			const names = Array.from(f.node.entries), v = view();
			let used = 0;

			for (let i = Number(cookie); i < names.length && used < len; i++) {
				const [name, node] = names[i], nameBytes = encoder.encode(name);
				const entry = new Uint8Array(24 + nameBytes.length), ev = new DataView(entry.buffer);

				ev.setBigUint64(0, BigInt(i + 1), true);
				ev.setBigUint64(8, BigInt(node.ino), true);
				ev.setUint32(16, nameBytes.length, true);
				ev.setUint8(20, node instanceof Dir ? FILETYPE.DIRECTORY : FILETYPE.REGULAR);
				entry.set(nameBytes, 24);

				const n = Math.min(entry.length, len - used);

				bytes(buf + used, n).set(entry.subarray(0, n));
				used += n;
			}
			v.setUint32(usedPtr, used, true);
			return E.SUCCESS;
		},
		fd_sync: () => E.SUCCESS,
		fd_datasync: () => E.SUCCESS,
		fd_advise: () => E.SUCCESS,
		fd_allocate: () => E.SUCCESS,
		path_open(dirFd, dirFlags, pathPtr, pathLen, oflags, rightsBase, rightsInheriting, fdFlags, fdPtr) {
			const at = locate(dirFd, pathPtr, pathLen);

			if (at.errno) {
				return at.errno;
			}

			let node = at.node;

			if (node === null) {
				if (!(oflags & O.CREAT)) {
					return E.NOENT;
				}
				node = new File();
				at.parent.entries.set(at.name, node);
			} else if ((oflags & O.CREAT) && (oflags & O.EXCL)) {
				return E.EXIST;
			}
			if ((oflags & O.DIRECTORY) && !(node instanceof Dir)) {
				return E.NOTDIR;
			}
			if (node instanceof File && (oflags & O.TRUNC)) {
				node.truncate(0);
			}

			const fd = nextFd++;

			fds.set(fd, node instanceof Dir ? { node } : { node, pos: 0, append: !!(fdFlags & FDFLAG_APPEND) });
			view().setUint32(fdPtr, fd, true);
			return E.SUCCESS;
		},
		path_filestat_get(dirFd, flags, pathPtr, pathLen, ptr) {
			const at = locate(dirFd, pathPtr, pathLen);

			if (at.errno) {
				return at.errno;
			}
			return at.node === null ? E.NOENT : filestat(ptr, at.node);
		},
		path_filestat_set_times: () => E.SUCCESS,
		path_create_directory(dirFd, pathPtr, pathLen) {
			const at = locate(dirFd, pathPtr, pathLen);

			if (at.errno) {
				return at.errno;
			}
			if (at.node !== null) {
				return E.EXIST;
			}
			at.parent.entries.set(at.name, new Dir());
			return E.SUCCESS;
		},
		path_remove_directory(dirFd, pathPtr, pathLen) {
			const at = locate(dirFd, pathPtr, pathLen);

			if (at.errno) {
				return at.errno;
			}
			if (!(at.node instanceof Dir) || at.parent === null) {
				return at.node === null ? E.NOENT : E.NOTDIR;
			}
			if (at.node.entries.size > 0) {
				return E.NOTEMPTY;
			}
			at.parent.entries.delete(at.name);
			return E.SUCCESS;
		},
		path_unlink_file(dirFd, pathPtr, pathLen) {
			const at = locate(dirFd, pathPtr, pathLen);

			if (at.errno) {
				return at.errno;
			}
			if (at.node === null) {
				return E.NOENT;
			}
			if (at.node instanceof Dir) {
				return E.ISDIR;
			}
			at.parent.entries.delete(at.name);
			return E.SUCCESS;
		},
		path_rename(oldFd, oldPtr, oldLen, newFd, newPtr, newLen) {
			const from = locate(oldFd, oldPtr, oldLen), to = locate(newFd, newPtr, newLen);

			if (from.errno || to.errno) {
				return from.errno || to.errno;
			}
			if (from.node === null || from.parent === null || to.parent === null) {
				return E.NOENT;
			}
			from.parent.entries.delete(from.name);
			to.parent.entries.set(to.name, from.node);
			return E.SUCCESS;
		},
		path_readlink: () => E.INVAL,
		poll_oneoff: () => E.NOSYS
	};

	/* whatever else the module imports: a function that says "not here" */
	const imports = {};

	for (const { module: from, name, kind } of WebAssembly.Module.imports(module)) {
		if (kind === 'function') {
			imports[from] = imports[from] || {};
			imports[from][name] = (from === 'wasi_snapshot_preview1' && wasi[name]) || (() => E.NOSYS);
		}
	}

	const text = (chunks) => {
		const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
		let at = 0;

		for (const c of chunks) {
			all.set(c, at);
			at += c.length;
		}
		return decoder.decode(all);
	};
	let code = 0, trap = '';

	try {
		const instance = await WebAssembly.instantiate(module, imports);

		memory = instance.exports.memory;
		instance.exports._start();
	} catch (e) {
		if (e instanceof Exit) {
			code = e.code;
		} else {
			code = 134;
			trap = `${args[0]}: fatal: ${e && e.message ? e.message : e}\n`;
		}
	}
	return { code, stdout: text(out[1]), stderr: text(out[2]) + trap };
}
//}}}
