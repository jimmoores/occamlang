/*
 *	razor-link.js -- link occam code that tranx86 translated to WebAssembly
 *	itself with an image of the run-time system and the libraries
 *	Copyright (C) 2026 The Razor developers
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

/*
 *	A Razor WebAssembly program is normally linked by the linker of the
 *	C compiler.  This file is for where there is none (a web page that
 *	compiles occam): it makes a program from
 *
 *	- an image: the run-time system and everything else that is written
 *	  in C, linked once by that linker into a module that exports
 *	  everything it defines ("razor --image" makes one),
 *	- the object files that "tranx86 --wasm-object" writes for the
 *	  modules of the program (docs/wasm.md says what is in them), and
 *	- the occam libraries that the program uses, as the archives that
 *	  are installed, when their occam code was translated that way too.
 *
 *	The program is the image with the code and data of the objects added
 *	at its end: nothing of the image moves, so nothing in it has to be
 *	changed but the sizes of its memory and its table.  A function or a
 *	piece of data that an object refers to by name is the one that another
 *	object defines, else what the image exports under that name, else what
 *	a member of a library defines, which is then added like the objects.
 *	Where an object defines a word of data that the image has too (the
 *	image has places for what the main module of a program tells the
 *	run-time system: _wsbytes, _occam_start and so on), the object's value
 *	is put in the image's place.
 *
 *	This is not a general linker.  It knows the relocations that tranx86
 *	writes and no others; object files of the C compiler are not for it,
 *	which is why what is written in C has to be in the image.
 *
 *	    RazorLink.link(image, objects, options) -> Uint8Array
 *	        image      the bytes of the image (Uint8Array)
 *	        objects    [{ name, bytes }]: the object files, the main
 *	                   module among them
 *	        options    { libraries: [{ name, bytes }] } the archives to
 *	                   take members from, in the order they are looked at;
 *	                   { exports: [names] } keeps only those exports of
 *	                   the image (default: all of them)
 *	                   { maxMemory: bytes } is how far the memory of the
 *	                   program may grow (default: as far as the image's)
 *	    RazorLink.archive(name, bytes) -> [{ name, bytes, tranx86, defined,
 *	            undefined }]
 *	        the members of an archive: whether tranx86 wrote each, and the
 *	        names it defines and needs (for whoever makes an image)
 *	    RazorLink.LinkError
 *	        what link() throws for anything wrong with its input; the
 *	        message says what, as a linker would
 *
 *	The same file works under node and in a page (the convention of the
 *	host's files: no import statement, one export as the last line).
 */

const RazorLink = (() => {
	'use strict';

	//{{{  errors
	class LinkError extends Error {
		constructor(message) {
			super(message);
			this.name = 'LinkError';
		}
	}
	//}}}
	//{{{  reading and writing
	const decoder = new TextDecoder('utf-8');
	const encoder = new TextEncoder();
	const PAGE = 65536;

	class Reader {
		constructor(bytes, pos = 0, end = bytes.length, what = 'the file') {
			this.b = bytes;
			this.p = pos;
			this.end = end;
			this.what = what;
		}

		byte() {
			if (this.p >= this.end) {
				throw new LinkError(this.what + ' ends in the middle of something');
			}
			return this.b[this.p++];
		}

		uleb() {
			let r = 0;
			let scale = 1;
			let b;

			do {
				b = this.byte();
				r += (b & 0x7f) * scale;
				scale *= 128;
			} while (b & 0x80);
			return r;
		}

		sleb() {
			let r = 0;
			let scale = 1;
			let b;

			do {
				b = this.byte();
				r += (b & 0x7f) * scale;
				scale *= 128;
			} while (b & 0x80);
			if (b & 0x40) {
				r -= scale;
			}
			return r;
		}

		name() {
			const n = this.uleb();

			return decoder.decode(this.bytes(n));
		}

		bytes(n) {
			if (this.p + n > this.end) {
				throw new LinkError(this.what + ' ends in the middle of something');
			}
			this.p += n;
			return this.b.subarray(this.p - n, this.p);
		}

		rest() {
			return this.bytes(this.end - this.p);
		}
	}

	class Writer {
		constructor() {
			this.b = new Uint8Array(1024);
			this.n = 0;
		}

		need(more) {
			if (this.n + more > this.b.length) {
				let size = this.b.length * 2;

				while (size < this.n + more) {
					size *= 2;
				}
				const nb = new Uint8Array(size);

				nb.set(this.b.subarray(0, this.n));
				this.b = nb;
			}
		}

		byte(v) {
			this.need(1);
			this.b[this.n++] = v;
		}

		bytes(a) {
			this.need(a.length);
			this.b.set(a, this.n);
			this.n += a.length;
		}

		uleb(v) {
			do {
				const b = v % 128;

				v = Math.floor(v / 128);
				this.byte(v ? (b | 0x80) : b);
			} while (v);
		}

		sleb(v) {
			for (;;) {
				const b = ((v % 128) + 128) % 128;

				v = Math.floor(v / 128);
				if ((v === 0 && !(b & 0x40)) || (v === -1 && (b & 0x40))) {
					this.byte(b);
					return;
				}
				this.byte(b | 0x80);
			}
		}

		name(s) {
			const a = encoder.encode(s);

			this.uleb(a.length);
			this.bytes(a);
		}

		section(id, w) {
			this.byte(id);
			this.uleb(w.n);
			this.bytes(w.b.subarray(0, w.n));
		}

		result() {
			return this.b.slice(0, this.n);
		}
	}

	/* the sections of a module: [{ id, name, start, end }] (start and end of the contents; name of a custom section) */
	function sections(bytes, what) {
		const list = [];
		const r = new Reader(bytes, 0, bytes.length, what);

		if (bytes.length < 8 || bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
			throw new LinkError(what + ' is not a WebAssembly file');
		}
		if (bytes[4] !== 1 || bytes[5] !== 0 || bytes[6] !== 0 || bytes[7] !== 0) {
			throw new LinkError(what + ' is WebAssembly of a version that is not known here');
		}
		r.p = 8;
		while (r.p < r.end) {
			const id = r.byte();
			const size = r.uleb();
			const s = { id, name: null, start: r.p, end: r.p + size };

			if (s.end > r.end) {
				throw new LinkError(what + ' ends in the middle of a section');
			}
			if (id === 0) {
				s.name = r.name();
				s.start = r.p;
			}
			list.push(s);
			r.p = s.end;
		}
		return list;
	}

	function limits(r) {
		const flags = r.byte();

		if (flags !== 0 && flags !== 1) {
			throw new LinkError(r.what + ' has a memory or a table of a kind that is not known here');
		}
		const min = r.uleb();

		return { min, max: flags ? r.uleb() : null };
	}

	function putLimits(w, l) {
		w.byte(l.max === null ? 0 : 1);
		w.uleb(l.min);
		if (l.max !== null) {
			w.uleb(l.max);
		}
	}

	/* a function type as a key: its bytes */
	function typeKey(r) {
		const start = r.p;

		if (r.byte() !== 0x60) {
			throw new LinkError(r.what + ' has a type that is not a function type');
		}
		r.bytes(r.uleb());
		r.bytes(r.uleb());
		return Array.from(r.b.subarray(start, r.p)).join(',');
	}
	//}}}
	//{{{  the image
	/* the value of a constant expression that is "i32.const N", else null */
	function constExpr(r) {
		const op = r.byte();
		let value = null;

		switch (op) {
		case 0x41:
			value = r.sleb();
			break;
		case 0x42:
			r.sleb();
			break;
		case 0x43:
			r.bytes(4);
			break;
		case 0x44:
			r.bytes(8);
			break;
		case 0x23:
		case 0xd2:
			r.uleb();
			break;
		case 0xd0:
			r.byte();
			break;
		default:
			throw new LinkError(r.what + ' has a constant of a kind that is not known here');
		}
		if (r.byte() !== 0x0b) {
			throw new LinkError(r.what + ' has a constant of a kind that is not known here');
		}
		return value;
	}

	function parseImage(bytes) {
		const what = 'the image';
		const img = {
			bytes,
			sections: sections(bytes, what),
			raw: new Map(),			/* contents of the sections that are kept as they are, by id */
			types: [],			/* keys */
			typesRaw: null,
			importFuncTypes: [],
			funcTypes: [],
			funcsRaw: null,
			table: null,
			memory: null,
			globals: [],			/* value of each (null unless a constant i32) */
			functions: new Map(),		/* exported functions: name -> index */
			data: new Map(),		/* exported addresses: name -> address */
			exports: [],
			elemCount: 0, elemRaw: null,
			codeCount: 0, codeRaw: null,
			dataCount: 0, dataRaw: null,
			hasDataCount: false,
			customs: []
		};

		for (const s of img.sections) {
			const r = new Reader(bytes, s.start, s.end, what);
			let n;

			switch (s.id) {
			case 0:
				img.customs.push({ name: s.name, contents: bytes.subarray(s.start, s.end) });
				break;
			case 1:
				n = r.uleb();
				img.typesRaw = bytes.subarray(r.p, s.end);
				for (let i = 0; i < n; i++) {
					img.types.push(typeKey(r));
				}
				break;
			case 2:
				img.raw.set(2, bytes.subarray(s.start, s.end));
				n = r.uleb();
				for (let i = 0; i < n; i++) {
					r.name();
					r.name();
					switch (r.byte()) {
					case 0:
						img.importFuncTypes.push(r.uleb());
						break;
					case 1:
						r.byte();
						limits(r);
						throw new LinkError('the image imports its table: it was not made for this');
					case 2:
						limits(r);
						throw new LinkError('the image imports its memory: it was not made for this');
					case 3:
						r.byte();
						r.byte();
						throw new LinkError('the image imports a global: it was not made for this');
					default:
						throw new LinkError('the image has an import of a kind that is not known here');
					}
				}
				break;
			case 3:
				n = r.uleb();
				img.funcsRaw = bytes.subarray(r.p, s.end);
				for (let i = 0; i < n; i++) {
					img.funcTypes.push(r.uleb());
				}
				break;
			case 4:
				if (r.uleb() !== 1) {
					throw new LinkError('the image has more than one table');
				}
				img.table = { type: r.byte() };
				Object.assign(img.table, limits(r));
				break;
			case 5:
				if (r.uleb() !== 1) {
					throw new LinkError('the image has more than one memory');
				}
				img.memory = limits(r);
				break;
			case 6:
				img.raw.set(6, bytes.subarray(s.start, s.end));
				n = r.uleb();
				for (let i = 0; i < n; i++) {
					r.byte();
					r.byte();
					img.globals.push(constExpr(r));
				}
				break;
			case 7:
				n = r.uleb();
				for (let i = 0; i < n; i++) {
					const start = r.p;
					const name = r.name();
					const kind = r.byte();
					const index = r.uleb();

					img.exports.push({ name, kind, index, raw: bytes.subarray(start, r.p) });
				}
				break;
			case 9:
				img.elemCount = r.uleb();
				img.elemRaw = r.rest();
				break;
			case 10:
				img.codeCount = r.uleb();
				img.codeRaw = r.rest();
				break;
			case 11:
				img.dataCount = r.uleb();
				img.dataRaw = r.rest();
				break;
			case 12:
				img.hasDataCount = true;
				break;
			default:
				/* start, tags: kept as they are */
				img.raw.set(s.id, bytes.subarray(s.start, s.end));
				break;
			}
		}
		if (!img.memory || !img.table || !img.codeRaw) {
			throw new LinkError('the image has no memory, no table or no code: it was not made for this');
		}
		for (const e of img.exports) {
			if (e.kind === 0) {
				img.functions.set(e.name, e.index);
			} else if (e.kind === 3 && img.globals[e.index] !== null && img.globals[e.index] !== undefined) {
				/* the linker exports a data symbol as a global that holds its address */
				img.data.set(e.name, img.globals[e.index] >>> 0);
			}
		}
		img.funcCount = img.importFuncTypes.length + img.funcTypes.length;
		return img;
	}

	function imageFuncType(img, index) {
		const n = img.importFuncTypes.length;

		return img.types[index < n ? img.importFuncTypes[index] : img.funcTypes[index - n]];
	}
	//}}}
	//{{{  object files
	const SYM_FUNCTION = 0;
	const SYM_DATA = 1;
	const FLAG_LOCAL = 0x02;
	const FLAG_UNDEFINED = 0x10;
	const FLAG_EXPLICIT_NAME = 0x40;

	const R_FUNCTION_INDEX_LEB = 0;
	const R_TABLE_INDEX_SLEB = 1;
	const R_TABLE_INDEX_I32 = 2;
	const R_MEMORY_ADDR_LEB = 3;
	const R_MEMORY_ADDR_SLEB = 4;
	const R_MEMORY_ADDR_I32 = 5;

	function parseObject(name, bytes) {
		const what = name;
		const obj = {
			name,
			types: [],			/* keys */
			typesRaw: [],			/* the bytes of each */
			importFuncs: [],		/* { name, type } */
			funcTypes: [],			/* of the functions it defines */
			code: null,			/* contents of the code section (a copy: it is changed) */
			bodies: [],			/* { start, end } of each function in it, without the size in front */
			data: null,			/* the same for the data section */
			segments: [],			/* { start, size, align, name, address } */
			symbols: [],
			relocs: [],			/* { section: 'code' | 'data', type, offset, index, addend } */
			funcIndex: []			/* where each function it defines is in the program */
		};
		const list = sections(bytes, what);
		let codeSection = -1;
		let dataSection = -1;

		list.forEach((s, at) => {
			const r = new Reader(bytes, s.start, s.end, what);
			let n;

			switch (s.id) {
			case 1:
				n = r.uleb();
				for (let i = 0; i < n; i++) {
					const start = r.p;

					obj.types.push(typeKey(r));
					obj.typesRaw.push(bytes.subarray(start, r.p));
				}
				break;
			case 2:
				n = r.uleb();
				for (let i = 0; i < n; i++) {
					const module = r.name();
					const field = r.name();

					switch (r.byte()) {
					case 0:
						obj.importFuncs.push({ name: field, type: r.uleb(), module });
						break;
					case 1:
						r.byte();
						limits(r);
						break;
					case 2:
						limits(r);
						break;
					default:
						throw new LinkError(what + ' imports something that is neither a function, the memory nor the table: ' + field);
					}
				}
				break;
			case 3:
				n = r.uleb();
				for (let i = 0; i < n; i++) {
					obj.funcTypes.push(r.uleb());
				}
				break;
			case 10:
				codeSection = at;
				obj.code = bytes.slice(s.start, s.end);
				{
					const cr = new Reader(obj.code, 0, obj.code.length, what);

					n = cr.uleb();
					for (let i = 0; i < n; i++) {
						const size = cr.uleb();

						obj.bodies.push({ start: cr.p, end: cr.p + size });
						cr.bytes(size);
					}
				}
				break;
			case 11:
				dataSection = at;
				obj.data = bytes.slice(s.start, s.end);
				{
					const dr = new Reader(obj.data, 0, obj.data.length, what);

					n = dr.uleb();
					for (let i = 0; i < n; i++) {
						if (dr.uleb() !== 0) {
							throw new LinkError(what + ' has a data segment of a kind that is not known here');
						}
						constExpr(dr);
						const size = dr.uleb();

						obj.segments.push({ start: dr.p, size, align: 0, name: '', address: 0 });
						dr.bytes(size);
					}
				}
				break;
			case 0:
				if (s.name === 'linking') {
					if (r.uleb() !== 2) {
						throw new LinkError(what + ' has linking information of a version that is not known here');
					}
					while (r.p < r.end) {
						const kind = r.byte();
						const size = r.uleb();
						const sub = new Reader(bytes, r.p, r.p + size, what);

						r.bytes(size);
						if (kind === 8) {
							n = sub.uleb();
							for (let i = 0; i < n; i++) {
								const sym = { kind: sub.byte(), flags: sub.uleb(), name: null, index: 0, segment: 0, offset: 0, size: 0 };

								if (sym.kind === SYM_DATA) {
									sym.name = sub.name();
									if (!(sym.flags & FLAG_UNDEFINED)) {
										sym.segment = sub.uleb();
										sym.offset = sub.uleb();
										sym.size = sub.uleb();
									}
								} else if (sym.kind === 3) {
									sym.index = sub.uleb();
								} else {
									sym.index = sub.uleb();
									if (!(sym.flags & FLAG_UNDEFINED) || (sym.flags & FLAG_EXPLICIT_NAME)) {
										sym.name = sub.name();
									}
								}
								obj.symbols.push(sym);
							}
						} else if (kind === 5) {
							n = sub.uleb();
							for (let i = 0; i < n; i++) {
								const segname = sub.name();
								const align = sub.uleb();

								sub.uleb();
								if (i < obj.segments.length) {
									obj.segments[i].name = segname;
									obj.segments[i].align = align;
								} else {
									obj.segmentInfo = obj.segmentInfo || [];
									obj.segmentInfo[i] = { name: segname, align };
								}
							}
						}
					}
				} else if (s.name === 'reloc.CODE' || s.name === 'reloc.DATA') {
					const target = r.uleb();

					n = r.uleb();
					for (let i = 0; i < n; i++) {
						const rel = { target, type: r.byte(), offset: r.uleb(), index: r.uleb(), addend: 0 };

						switch (rel.type) {
						case R_MEMORY_ADDR_LEB:
						case R_MEMORY_ADDR_SLEB:
						case R_MEMORY_ADDR_I32:
							rel.addend = r.sleb();
							break;
						case R_FUNCTION_INDEX_LEB:
						case R_TABLE_INDEX_SLEB:
						case R_TABLE_INDEX_I32:
							break;
						default:
							throw new LinkError(what + ' has a relocation of a kind that this linker does not know (' + rel.type +
									'): it links what tranx86 --wasm-object writes, not the object files of a C compiler');
						}
						obj.relocs.push(rel);
					}
				}
				break;
			default:
				break;
			}
		});
		/* the names and alignments of segments may come before the segments */
		if (obj.segmentInfo) {
			obj.segmentInfo.forEach((info, i) => {
				if (info && obj.segments[i]) {
					obj.segments[i].name = info.name;
					obj.segments[i].align = info.align;
				}
			});
		}
		for (const rel of obj.relocs) {
			if (rel.target === codeSection) {
				rel.section = 'code';
			} else if (rel.target === dataSection) {
				rel.section = 'data';
			} else {
				throw new LinkError(what + ' has relocations for a section that is neither its code nor its data');
			}
		}
		if (obj.bodies.length !== obj.funcTypes.length) {
			throw new LinkError(what + ' does not have a body for each of its functions');
		}
		/* an undefined function is named by its import */
		for (const sym of obj.symbols) {
			if (sym.kind === SYM_FUNCTION && (sym.flags & FLAG_UNDEFINED) && sym.name === null) {
				if (sym.index >= obj.importFuncs.length) {
					throw new LinkError(what + ' has a symbol for a function that it neither defines nor imports');
				}
				sym.name = obj.importFuncs[sym.index].name;
			}
		}
		return obj;
	}

	function objectFuncType(obj, index) {
		const n = obj.importFuncs.length;

		return obj.types[index < n ? obj.importFuncs[index].type : obj.funcTypes[index - n]];
	}
	//}}}
	//{{{  libraries
	function ascii(bytes) {
		let s = '';

		for (let i = 0; i < bytes.length; i++) {
			s += String.fromCharCode(bytes[i]);
		}
		return s;
	}

	/* an archive as "ar" writes it, with the index of symbols that the linker's tools put first */
	function parseArchive(name, bytes) {
		const ar = { name, bytes, index: new Map(), members: new Map(), loaded: new Set() };
		let longnames = '';
		let pos = 8;

		if (bytes.length < 8 || ascii(bytes.subarray(0, 8)) !== '!<arch>\n') {
			throw new LinkError(name + ' is not a library (an archive of object files)');
		}
		while (pos + 60 <= bytes.length) {
			const header = ascii(bytes.subarray(pos, pos + 60));
			const size = parseInt(header.slice(48, 58), 10);
			const start = pos + 60;
			let member = header.slice(0, 16).replace(/ +$/, '');

			if (header.slice(58, 60) !== '`\n' || !(size >= 0) || start + size > bytes.length) {
				throw new LinkError(name + ' is damaged');
			}
			if (member === '/') {
				const view = new DataView(bytes.buffer, bytes.byteOffset + start, size);
				const n = view.getUint32(0);
				let p = 4 + (4 * n);

				for (let i = 0; i < n; i++) {
					let e = p;

					while (e < size && view.getUint8(e) !== 0) {
						e++;
					}
					const symbol = decoder.decode(bytes.subarray(start + p, start + e));

					if (!ar.index.has(symbol)) {
						ar.index.set(symbol, view.getUint32(4 + (4 * i)));
					}
					p = e + 1;
				}
			} else if (member === '//') {
				longnames = ascii(bytes.subarray(start, start + size));
			} else if (member === '__.SYMDEF' || member.startsWith('#1/')) {
				throw new LinkError(name + ' is an archive of a kind that is not known here');
			} else {
				if (/^\/[0-9]+$/.test(member)) {
					const at = parseInt(member.slice(1), 10);
					const to = longnames.indexOf('/\n', at);

					member = longnames.slice(at, to < 0 ? longnames.length : to);
				} else if (member.endsWith('/')) {
					member = member.slice(0, -1);
				}
				ar.members.set(pos, { name: member, bytes: bytes.subarray(start, start + size) });
			}
			pos = start + size + (size & 1);
		}
		return ar;
	}

	/* whether tranx86 wrote an object file: it says so */
	function isTranx86(bytes, what) {
		for (const s of sections(bytes, what)) {
			if (s.id === 0 && s.name === 'producers') {
				const r = new Reader(bytes, s.start, s.end, what);
				let fields = r.uleb();

				while (fields-- > 0) {
					r.name();
					for (let n = r.uleb(); n > 0; n--) {
						if (r.name() === 'tranx86') {
							return true;
						}
						r.name();
					}
				}
			}
		}
		return false;
	}

	/* the names that any object file defines and needs: { defined: [name], undefined: [name] } */
	function objectNames(bytes, what) {
		const result = { defined: [], undefined: [] };
		const imports = [];

		for (const s of sections(bytes, what)) {
			const r = new Reader(bytes, s.start, s.end, what);

			if (s.id === 2) {
				for (let n = r.uleb(); n > 0; n--) {
					r.name();
					const field = r.name();

					switch (r.byte()) {
					case 0:
						r.uleb();
						imports.push(field);
						break;
					case 1:
						r.byte();
						limits(r);
						break;
					case 2:
						limits(r);
						break;
					case 3:
						r.byte();
						r.byte();
						break;
					default:
						r.byte();
						r.uleb();
						break;
					}
				}
			} else if (s.id === 0 && s.name === 'linking') {
				r.uleb();
				while (r.p < r.end) {
					const kind = r.byte();
					const size = r.uleb();
					const sub = new Reader(bytes, r.p, r.p + size, what);

					r.bytes(size);
					if (kind !== 8) {
						continue;
					}
					for (let n = sub.uleb(); n > 0; n--) {
						const symkind = sub.byte();
						const flags = sub.uleb();
						let symname = null;

						if (symkind === SYM_DATA) {
							symname = sub.name();
							if (!(flags & FLAG_UNDEFINED)) {
								sub.uleb();
								sub.uleb();
								sub.uleb();
							}
						} else if (symkind === 3) {
							sub.uleb();
						} else {
							const index = sub.uleb();

							if (!(flags & FLAG_UNDEFINED) || (flags & FLAG_EXPLICIT_NAME)) {
								symname = sub.name();
							} else if (symkind === SYM_FUNCTION) {
								symname = imports[index];
							}
						}
						if (symname === null || symname === undefined || (flags & FLAG_LOCAL) || (symkind !== SYM_FUNCTION && symkind !== SYM_DATA)) {
							continue;
						}
						((flags & FLAG_UNDEFINED) ? result.undefined : result.defined).push(symname);
					}
				}
			}
		}
		return result;
	}

	function archive(name, bytes) {
		const ar = parseArchive(name, bytes);
		const list = [];

		for (const member of ar.members.values()) {
			const what = name + '(' + member.name + ')';
			const names = objectNames(member.bytes, what);

			list.push({ name: member.name, bytes: member.bytes, tranx86: isTranx86(member.bytes, what), defined: names.defined, undefined: names.undefined });
		}
		return list;
	}
	//}}}
	//{{{  linking
	function link(image, objects, options = {}) {
		const img = parseImage(image);
		const libs = (options.libraries || []).map((l) => parseArchive(l.name, l.bytes));
		const objs = [];
		const funcs = new Map();		/* functions that the objects define for each other: name -> { obj, sym } */
		const data = new Map();			/* the same for data */
		const newTypes = [];			/* bytes of the types that the image does not have */
		const typeIndex = new Map(img.types.map((key, i) => [key, i]));
		const tableBase = img.table.min;
		const elems = [];			/* the functions in the new part of the table */
		const slots = new Map();
		const names = [];			/* [index, name] of the new functions, for the name section */
		let nextFunc = img.funcCount;
		let address = img.memory.min * PAGE;

		//{{{  the objects, and the members of libraries that they need
		function add(obj) {
			objs.push(obj);
			for (const sym of obj.symbols) {
				if ((sym.flags & FLAG_UNDEFINED) || (sym.flags & FLAG_LOCAL)) {
					continue;
				}
				const table = (sym.kind === SYM_FUNCTION) ? funcs : ((sym.kind === SYM_DATA) ? data : null);

				if (!table) {
					continue;
				}
				if (table.has(sym.name)) {
					throw new LinkError(sym.name + ' is defined twice: in ' + table.get(sym.name).obj.name + ' and in ' + obj.name);
				}
				table.set(sym.name, { obj, sym });
			}
		}

		objects.forEach((o) => {
			if (!isTranx86(o.bytes, o.name)) {
				throw new LinkError(o.name + ' is not an object file that tranx86 --wasm-object wrote: this linker links nothing else ' +
						'(what is written in C has to be in the image, or the program linked by the C compiler)');
			}
			add(parseObject(o.name, o.bytes));
		});
		for (let i = 0; i < objs.length; i++) {
			for (const sym of objs[i].symbols) {
				if (!(sym.flags & FLAG_UNDEFINED) || (sym.kind !== SYM_FUNCTION && sym.kind !== SYM_DATA)) {
					continue;
				}
				if (((sym.kind === SYM_FUNCTION) ? funcs : data).has(sym.name) || ((sym.kind === SYM_FUNCTION) ? img.functions : img.data).has(sym.name)) {
					continue;
				}
				for (const lib of libs) {
					const at = lib.index.get(sym.name);
					const member = (at === undefined) ? undefined : lib.members.get(at);

					if (!member || lib.loaded.has(at)) {
						continue;
					}
					const what = lib.name + '(' + member.name + ')';

					if (!isTranx86(member.bytes, what)) {
						throw new LinkError(sym.name + ' is in ' + what + ', which is an object file of a C compiler: this linker needs ' +
								'the occam code of the libraries translated by tranx86 --wasm-object, and what is written in C in the image');
					}
					lib.loaded.add(at);
					add(parseObject(what, member.bytes));
					break;
				}
			}
		}
		for (const obj of objs) {
			obj.funcIndex = obj.funcTypes.map(() => nextFunc++);
			for (const sym of obj.symbols) {
				if (sym.kind === SYM_FUNCTION && !(sym.flags & FLAG_UNDEFINED) && sym.name !== null) {
					names.push([obj.funcIndex[sym.index - obj.importFuncs.length], sym.name]);
				}
			}
		}
		//}}}
		//{{{  where the data goes: after the memory of the image, or in the place that the image has for it
		for (const obj of objs) {
			obj.segments.forEach((seg, k) => {
				const whole = obj.symbols.find((sym) => sym.kind === SYM_DATA && !(sym.flags & (FLAG_UNDEFINED | FLAG_LOCAL)) &&
						sym.segment === k && sym.offset === 0 && sym.size === seg.size && img.data.has(sym.name));

				if (whole) {
					seg.address = img.data.get(whole.name);
					seg.override = true;
				} else {
					const a = 2 ** seg.align;

					address = Math.ceil(address / a) * a;
					seg.address = address;
					address += seg.size;
				}
			});
		}
		if (address > 0xffff0000) {
			throw new LinkError('the program does not fit in the memory of a WebAssembly module');
		}
		//}}}
		//{{{  what a symbol stands for
		function functionOf(obj, sym) {
			if (!(sym.flags & FLAG_UNDEFINED)) {
				return obj.funcIndex[sym.index - obj.importFuncs.length];
			}
			const type = objectFuncType(obj, sym.index);
			const def = funcs.get(sym.name);

			if (def) {
				if (objectFuncType(def.obj, def.sym.index) !== type) {
					throw new LinkError(sym.name + ' is not used in ' + obj.name + ' with the type it is defined with in ' + def.obj.name);
				}
				return def.obj.funcIndex[def.sym.index - def.obj.importFuncs.length];
			}
			if (img.functions.has(sym.name)) {
				const index = img.functions.get(sym.name);

				if (imageFuncType(img, index) !== type) {
					throw new LinkError(sym.name + ' is not used in ' + obj.name + ' with the type it has in the image');
				}
				return index;
			}
			throw new LinkError('undefined symbol: ' + sym.name + ' (used in ' + obj.name + ')');
		}

		function addressOf(obj, sym) {
			if (!(sym.flags & FLAG_UNDEFINED)) {
				return obj.segments[sym.segment].address + sym.offset;
			}
			const def = data.get(sym.name);

			if (def) {
				return def.obj.segments[def.sym.segment].address + def.sym.offset;
			}
			if (img.data.has(sym.name)) {
				return img.data.get(sym.name);
			}
			throw new LinkError('undefined symbol: ' + sym.name + ' (used in ' + obj.name + ')');
		}

		function slotOf(func) {
			if (!slots.has(func)) {
				slots.set(func, tableBase + elems.length);
				elems.push(func);
			}
			return slots.get(func);
		}
		//}}}
		//{{{  the places that hold the index of a function or an address
		for (const obj of objs) {
			for (const rel of obj.relocs) {
				const buf = (rel.section === 'code') ? obj.code : obj.data;
				const sym = obj.symbols[rel.index];
				let value;
				let i;

				if (!sym) {
					throw new LinkError(obj.name + ' has a relocation without a symbol');
				}
				switch (rel.type) {
				case R_FUNCTION_INDEX_LEB:
				case R_TABLE_INDEX_SLEB:
				case R_TABLE_INDEX_I32:
					if (sym.kind !== SYM_FUNCTION) {
						throw new LinkError(obj.name + ' uses ' + sym.name + ' as a function, which it is not');
					}
					value = functionOf(obj, sym);
					if (rel.type !== R_FUNCTION_INDEX_LEB) {
						value = slotOf(value);
					}
					break;
				default:
					if (sym.kind !== SYM_DATA) {
						throw new LinkError(obj.name + ' uses ' + sym.name + ' as data, which it is not');
					}
					value = (addressOf(obj, sym) + rel.addend) >>> 0;
					break;
				}
				if (rel.type === R_TABLE_INDEX_I32 || rel.type === R_MEMORY_ADDR_I32) {
					if (rel.offset + 4 > buf.length) {
						throw new LinkError(obj.name + ' has a relocation outside its ' + rel.section);
					}
					buf[rel.offset] = value & 0xff;
					buf[rel.offset + 1] = (value >>> 8) & 0xff;
					buf[rel.offset + 2] = (value >>> 16) & 0xff;
					buf[rel.offset + 3] = (value >>> 24) & 0xff;
				} else {
					/* a number of five bytes, whatever its value */
					if (rel.offset + 5 > buf.length || !(buf[rel.offset + 3] & 0x80) || (buf[rel.offset + 4] & 0x80)) {
						throw new LinkError(obj.name + ' has a relocation where there is no place for one');
					}
					if (rel.type === R_FUNCTION_INDEX_LEB || rel.type === R_MEMORY_ADDR_LEB) {
						for (i = 0; i < 5; i++) {
							buf[rel.offset + i] = (value & 0x7f) | (i < 4 ? 0x80 : 0);
							value >>>= 7;
						}
					} else {
						value |= 0;
						for (i = 0; i < 5; i++) {
							buf[rel.offset + i] = (value & 0x7f) | (i < 4 ? 0x80 : 0);
							value >>= 7;
						}
					}
				}
			}
		}
		//}}}
		//{{{  the types of the new functions
		const newFuncTypes = [];

		for (const obj of objs) {
			for (const t of obj.funcTypes) {
				const key = obj.types[t];

				if (!typeIndex.has(key)) {
					typeIndex.set(key, img.types.length + newTypes.length);
					newTypes.push(obj.typesRaw[t]);
				}
				newFuncTypes.push(typeIndex.get(key));
			}
		}
		//}}}
		//{{{  the program
		const out = new Writer();
		const pages = Math.ceil(address / PAGE);
		let w;

		out.bytes(image.subarray(0, 8));
		/* types */
		w = new Writer();
		w.uleb(img.types.length + newTypes.length);
		w.bytes(img.typesRaw);
		newTypes.forEach((t) => w.bytes(t));
		out.section(1, w);
		/* imports */
		if (img.raw.has(2)) {
			out.byte(2);
			out.uleb(img.raw.get(2).length);
			out.bytes(img.raw.get(2));
		}
		/* functions */
		w = new Writer();
		w.uleb(img.funcTypes.length + newFuncTypes.length);
		w.bytes(img.funcsRaw);
		newFuncTypes.forEach((t) => w.uleb(t));
		out.section(3, w);
		/* the table, with room for the functions whose address the new code and data take */
		w = new Writer();
		w.uleb(1);
		w.byte(img.table.type);
		putLimits(w, {
			min: tableBase + elems.length,
			max: (img.table.max === null) ? null : Math.max(img.table.max, tableBase + elems.length)
		});
		out.section(4, w);
		/* the memory, with room for the new data */
		w = new Writer();
		w.uleb(1);
		{
			let max = img.memory.max;

			if (options.maxMemory) {
				max = Math.ceil(options.maxMemory / PAGE);
			}
			putLimits(w, { min: Math.max(pages, img.memory.min), max: (max === null) ? null : Math.max(max, pages, img.memory.min) });
		}
		out.section(5, w);
		/* tags, globals */
		for (const id of [13, 6]) {
			if (img.raw.has(id)) {
				out.byte(id);
				out.uleb(img.raw.get(id).length);
				out.bytes(img.raw.get(id));
			}
		}
		/* exports */
		{
			const keep = options.exports ? new Set(options.exports) : null;
			const kept = img.exports.filter((e) => !keep || keep.has(e.name));

			w = new Writer();
			w.uleb(kept.length);
			kept.forEach((e) => w.bytes(e.raw));
			out.section(7, w);
		}
		/* start */
		if (img.raw.has(8)) {
			out.byte(8);
			out.uleb(img.raw.get(8).length);
			out.bytes(img.raw.get(8));
		}
		/* elements */
		if (img.elemCount || elems.length) {
			w = new Writer();
			w.uleb(img.elemCount + (elems.length ? 1 : 0));
			if (img.elemRaw) {
				w.bytes(img.elemRaw);
			}
			if (elems.length) {
				w.byte(0x00);
				w.byte(0x41);
				w.sleb(tableBase);
				w.byte(0x0b);
				w.uleb(elems.length);
				elems.forEach((f) => w.uleb(f));
			}
			out.section(9, w);
		}
		/* the number of data segments */
		{
			let count = img.dataCount;

			objs.forEach((obj) => { count += obj.segments.length; });
			if (img.hasDataCount) {
				w = new Writer();
				w.uleb(count);
				out.section(12, w);
			}
			/* code */
			w = new Writer();
			w.uleb(img.codeCount + newFuncTypes.length);
			w.bytes(img.codeRaw);
			for (const obj of objs) {
				for (const body of obj.bodies) {
					w.uleb(body.end - body.start);
					w.bytes(obj.code.subarray(body.start, body.end));
				}
			}
			out.section(10, w);
			/* data: the image's, then the objects', whose segments for the image's places come last and so count */
			w = new Writer();
			w.uleb(count);
			if (img.dataRaw) {
				w.bytes(img.dataRaw);
			}
			for (const obj of objs) {
				for (const seg of obj.segments) {
					w.byte(0x00);
					w.byte(0x41);
					w.sleb(seg.address | 0);
					w.byte(0x0b);
					w.uleb(seg.size);
					w.bytes(obj.data.subarray(seg.start, seg.start + seg.size));
				}
			}
			if (count) {
				out.section(11, w);
			}
		}
		/* custom sections: the names of the new functions are added to those of the image */
		for (const c of img.customs) {
			w = new Writer();
			w.name(c.name);
			if (c.name === 'name' && names.length) {
				const r = new Reader(c.contents, 0, c.contents.length, 'the image');

				try {
					while (r.p < r.end) {
						const id = r.byte();
						const size = r.uleb();
						const body = r.bytes(size);

						if (id === 1) {
							const br = new Reader(body, 0, body.length, 'the image');
							const n = br.uleb();
							const sw = new Writer();

							sw.uleb(n + names.length);
							sw.bytes(br.rest());
							names.sort((a, b) => a[0] - b[0]);
							names.forEach(([index, fname]) => {
								sw.uleb(index);
								sw.name(fname);
							});
							w.byte(1);
							w.uleb(sw.n);
							w.bytes(sw.b.subarray(0, sw.n));
						} else {
							w.byte(id);
							w.uleb(size);
							w.bytes(body);
						}
					}
				} catch (e) {
					/* names are for people: without them the program is the same */
					continue;
				}
			} else {
				w.bytes(c.contents);
			}
			out.section(0, w);
		}
		return out.result();
		//}}}
	}
	//}}}

	return { link, archive, LinkError };
})();

export default RazorLink;
