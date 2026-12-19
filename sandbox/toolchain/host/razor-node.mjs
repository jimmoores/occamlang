#!/usr/bin/env node
/*
 *	razor-node.mjs -- run a Razor WebAssembly program under node
 *	Copyright (C) 2026 The Razor developers
 *
 *	usage: node razor-node.mjs [--plugin FILE]... PROG.wasm [ARGUMENT]...
 *
 *	The node binding of razor-rt.js: the terminal, pipes and files as
 *	a native occam program has them, the file system through node:wasi,
 *	signals and the exit status.
 *
 *	The program's name (its argument 0) is PROG.wasm without ".wasm",
 *	or the value of RAZOR_WASM_NAME when that is set: the driver's
 *	launcher script sets it when it was started through a symbolic
 *	link.  The variable is removed from the program's environment.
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

import fs from 'node:fs';
import tty from 'node:tty';
import RazorRuntime from './razor-rt.js';
import { importPlugin, needsPlugins, pluginFiles } from './razor-nodelib.mjs';

//{{{  constants
const USAGE = 'usage: razor-node.mjs [--plugin FILE]... PROG.wasm [ARGUMENT]...\n';

const STATUS_USAGE = 64;

/* standard input is paused when this much of it waits to be read by the program, and resumed below the second figure */
const STDIN_HIGH = 65536, STDIN_LOW = 4096;

/* how often a poll of C code looks at standard input while it waits, in milliseconds */
const STDIN_LOOK_MS = 5;

/* WASI numbers (file types and errors) */
const FILETYPE = { unknown: 0, character: 2, directory: 3, file: 4, socket: 6 };
const ERRNO = { EBADF: 8, EFBIG: 22, EINVAL: 28, EIO: 29, ENOSPC: 51, ENXIO: 60, EPERM: 63, ESPIPE: 70 };

const SHOW_CURSOR = Buffer.from('\x1b[?25h');

/* the signals that end a native occam program tidily, with status 0 */
const END_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'];

/* C code that waits this long (milliseconds), in one wait or in several, lets those signals act by themselves: see cWaits () */
const LONG_WAIT_MS = 20;
//}}}
//{{{  state
let rt = null;			/* the running program */
let rawMode = false;		/* standard input is a terminal that this program switched to raw mode */
let stdinMode = null;		/* 'tty', 'stream' or 'file' once the program has polled standard input */
let stdinWatched = false;	/* input is pushed as it arrives: something in the program has waited for it */
let stdinPaused = false;
let stdinWaits = null;		/* whether a read of standard input can have to wait (a terminal, a pipe): known once asked */
let stdinLookBuffer = null;	/* what stdinPoll reads into */
let firstWait = null;		/* when C code first waited in the current slice (performance.now ()) */
let handlersAway = false;	/* the handlers of END_SIGNALS are away until the program returns to the host */
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
//}}}
//{{{  output
/* block for MS milliseconds */
function sleep(ms) {
	Atomics.wait(sleepCell, 0, 0, ms);
}

/*
 *	Output goes straight to the descriptor: what is written through
 *	process.stdout is lost when process.exit () follows, and touching
 *	that stream makes a pipe non-blocking for everybody.
 */
function writeAll(fd, data) {
	let done = 0;

	while (done < data.length) {
		try {
			done += fs.writeSync(fd, data, done, data.length - done);
		} catch (e) {
			if (e.code !== 'EAGAIN') {
				throw e;
			}
			sleep(1);
		}
	}
}

/* a message of the launcher itself */
function say(text) {
	try {
		writeAll(2, Buffer.from('razor: ' + text + '\n'));
	} catch (e) {
		/* nowhere to say it */
	}
}
//}}}
//{{{  the terminal
/* undo what the keyboard did to the terminal, as the native run time does when it exits */
function restoreTerminal() {
	if (rawMode) {
		rawMode = false;
		try {
			writeAll(1, SHOW_CURSOR);
		} catch (e) {
			/* standard output has gone */
		}
		try {
			process.stdin.setRawMode(false);
		} catch (e) {
			/* so has the terminal */
		}
	}
}

/* every way out ends here */
function leave(status) {
	restoreTerminal();
	process.exit(status);
}

/* end the program as a terminating signal does natively: tidily, with status 0 */
function interrupt() {
	if (rt !== null) {
		rt.exit(0);
	}
	leave(0);
}

/* the handlers of END_SIGNALS: put them in place, or take them away (a signal then has its default action) */
function signalHandlers(on) {
	for (const signal of END_SIGNALS) {
		if (on) {
			process.on(signal, interrupt);
		} else {
			process.removeListener(signal, interrupt);
		}
	}
}

/*
 *	Runs FN, which may block the whole process for long.  No JavaScript
 *	runs meanwhile, a signal handler included, so the handlers are taken
 *	away for the duration: the interrupt key then ends the program at
 *	once, by the signal itself.  Not when the terminal is in raw mode:
 *	there it has to be restored, and the interrupt key is a byte of
 *	input anyway.  (A signal that arrived before, while the program ran
 *	without coming back to the host, is lost then: node drops a signal
 *	whose handler goes away before the event loop has called it.)
 */
function blocking(fn) {
	if (rawMode || handlersAway) {
		return fn();
	}
	signalHandlers(false);
	try {
		return fn();
	} finally {
		signalHandlers(true);
	}
}

/*
 *	C code of the program is about to wait: a sleep, or a poll of
 *	standard input with any time limit (0 included).  C code that waits
 *	in a loop of short waits, without coming back to the host, would
 *	keep a signal from acting for as long as the loop runs (for ever, a
 *	loop of polls that only ask).  So from the first wait that begins
 *	LONG_WAIT_MS or more after the first wait of the slice (or of the
 *	start), whichever C functions they are in, the handlers are away
 *	until the program returns to the host (returned ()), as during one
 *	long wait (blocking ()).  Not from a wait that begins sooner: C code
 *	that computes for long and then polls once would otherwise lose a
 *	signal that arrived while it computed (see blocking ()), which the
 *	handler takes when the program returns to the host.
 */
function cWaits() {
	const now = performance.now();

	if (firstWait === null) {
		firstWait = now;
	} else if (!handlersAway && !rawMode && now - firstWait >= LONG_WAIT_MS) {
		signalHandlers(false);
		handlersAway = true;
	}
}

/* the program has returned to the host, where a signal is handled again */
function returned() {
	firstWait = null;
	if (handlersAway) {
		handlersAway = false;
		signalHandlers(true);
	}
}

/* the stop key or signal: give the terminal back, stop, and take it again when continued */
function suspend() {
	const wasRaw = rawMode;

	restoreTerminal();
	process.kill(process.pid, 'SIGSTOP');
	if (wasRaw) {
		try {
			process.stdin.setRawMode(true);
			rawMode = true;
		} catch (e) {
			/* not our terminal any more */
		}
	}
}
//}}}
//{{{  standard input
/*
 *	Bytes from a terminal in raw mode, made to look like the native
 *	terminal (which stays in a mode where the driver maps CR to LF and
 *	turns the interrupt, quit and stop keys into signals).  Returns
 *	the bytes for the program.
 */
function cookKeys(chunk) {
	const out = Buffer.from(chunk);
	let n = 0;

	for (let i = 0; i < chunk.length; i++) {
		const c = chunk[i];

		if (c === 3 || c === 28) {
			interrupt();
		} else if (c === 26) {
			suspend();
		} else {
			out[n++] = c === 13 ? 10 : c;
		}
	}
	return out.subarray(0, n);
}

/* can a read of standard input have to wait? */
function stdinCanWait() {
	if (stdinWaits === null) {
		try {
			const stat = fs.fstatSync(0);

			stdinWaits = tty.isatty(0) || stat.isFIFO() || stat.isSocket();
		} catch (e) {
			stdinWaits = false;
		}
	}
	return stdinWaits;
}

/*
 *	The program polled standard input for the first time: its keyboard
 *	process, or C code.  Nothing touches the terminal or reads input
 *	before this, so that a program which does not use standard input
 *	leaves both to whoever runs next.  True when input never has to be
 *	waited for: the run time then fetches it read by read (stdinRead).
 */
function stdinActivate() {
	if (!stdinCanWait()) {
		/*
		 * A file.  Nothing is read ahead, so that the program takes
		 * exactly the bytes it reads, and whoever reads the same file
		 * next (the next command of a shell loop) goes on from there.
		 */
		stdinMode = 'file';
		return true;
	}
	stdinMode = tty.isatty(0) ? 'tty' : 'stream';
	/*
	 * Node's stream for the descriptor is made now, but not read: that
	 * makes the descriptor one that a read does not wait on, which a
	 * poll with a time limit needs (stdinPoll).  A terminal is opened
	 * again for it, so that the change reaches nobody else.  The
	 * terminal itself stays as it is until the program waits for a
	 * key (stdinWatch): C code that only polls finds it as natively.
	 */
	void process.stdin;
	return false;
}

/*
 *	Something in the program has parked until there is input (the
 *	keyboard process, when no key is there): from now on input is
 *	pushed as it arrives, and keys come from a terminal one by one and
 *	unechoed.
 */
function stdinWatch() {
	stdinWatched = true;
	if (stdinMode === 'tty') {
		try {
			process.stdin.setRawMode(true);
			rawMode = true;
			process.on('SIGTSTP', suspend);
		} catch (e) {
			/* a terminal that cannot be switched: keys arrive a line at a time */
		}
	}
	process.stdin.on('data', (chunk) => {
		rt.stdin.push(rawMode ? cookKeys(chunk) : chunk);
		if (!stdinPaused && rt.stdin.size > STDIN_HIGH) {
			stdinPaused = true;
			process.stdin.pause();
		}
	});
	process.stdin.on('end', () => rt.stdin.end());
	process.stdin.on('error', () => rt.stdin.end());
}

/* the program took input from the queue, SIZE bytes are left */
function stdinConsumed(size) {
	if (stdinPaused && size < STDIN_LOW) {
		stdinPaused = false;
		process.stdin.resume();
	}
}

/*
 *	The program reads standard input and nothing is queued (C code that
 *	reads without asking first, or any read of a file): read on the
 *	spot, and block until there is something, as the native program
 *	would.  Up to MAX bytes, null at end of input, or nothing when the
 *	input went into the queue by another way.
 */
function stdinRead(max) {
	const buf = Buffer.allocUnsafe(Math.max(1, Math.min(max, STDIN_HIGH)));
	const read = () => {
		for (;;) {
			try {
				return fs.readSync(0, buf, 0, buf.length, null);
			} catch (e) {
				if (e.code === 'EAGAIN') {
					/* a descriptor that node's stream has made non-blocking (stdinActivate) */
					sleep(5);
				} else if (e.code !== 'EINTR') {
					return 0;
				}
			}
		}
	};

	if (stdinTaken()) {
		return buf.subarray(0, 0);
	}
	for (;;) {
		const n = stdinCanWait() ? blocking(read) : read();

		if (n === 0) {
			return null;
		}

		const data = rawMode ? cookKeys(buf.subarray(0, n)) : buf.subarray(0, n);

		if (data.length > 0) {
			return data;
		}
	}
}

/*
 *	What the stream took from the descriptor already (while it was
 *	paused) comes before anything that is read from the descriptor
 *	itself.  Reading it from the stream hands it to the listener that
 *	stdinWatch () installed.  True when that queued some input, or the
 *	end.
 */
function stdinTaken() {
	if (stdinWatched) {
		const queued = rt.stdin.size;

		process.stdin.read();
		return rt.stdin.size > queued || rt.stdin.eof;
	}
	return false;
}

/*
 *	C code polls standard input with a time limit of MS milliseconds (0:
 *	it only asks), and nothing is queued.  What the stream took from the
 *	descriptor already answers it at once, as it answers a read
 *	(stdinRead): that is no wait.  Otherwise the stream delivers input
 *	only when the program has gone back to the event loop, which C code
 *	that polls in a loop never does: so the descriptor itself is looked
 *	at, until there is input or the time is up, as the poll would
 *	natively.  What is read is pushed as the stream's input is.
 */
function stdinPoll(ms) {
	const end = performance.now() + ms;
	/* (C code may poll in a loop without ever waiting: one buffer does for all) */
	const buf = stdinLookBuffer || (stdinLookBuffer = Buffer.allocUnsafe(STDIN_HIGH));
	/* true when there is input now (or the end) */
	const look = () => {
		let n;

		if (stdinTaken()) {
			return true;
		}
		try {
			n = fs.readSync(0, buf, 0, buf.length, null);
		} catch (e) {
			if (e.code === 'EAGAIN' || e.code === 'EINTR') {
				return false;
			}
			n = 0;
		}
		if (n === 0) {
			rt.stdin.end();
			return true;
		}

		const data = rawMode ? cookKeys(buf.subarray(0, n)) : buf.subarray(0, n);

		rt.stdin.push(data);
		return data.length > 0;
	};
	const wait = () => {
		while (!look()) {
			const left = end - performance.now();

			if (left <= 0) {
				return;
			}
			sleep(Math.min(STDIN_LOOK_MS, left));
		}
	};

	if (stdinTaken()) {
		/* no wait: the handlers stay, as for a read (stdinRead) */
		return;
	}
	/* as long as a sleep of C code: see binding.sleep below */
	cWaits();
	if (ms >= LONG_WAIT_MS) {
		blocking(wait);
	} else {
		wait();
	}
}
//}}}
//{{{  plug-ins
/*
 *	Plug-ins provide functions of the "razor" import module: see
 *	razor-nodelib.mjs for where they come from, and how they are loaded.
 */
async function loadPlugins(named) {
	const plugins = [];
	let files;

	try {
		files = pluginFiles(named);
	} catch (e) {
		throw new RazorRuntime.LoadError(e.message);
	}
	for (const { name, file } of files) {
		try {
			plugins.push({ file: name, factory: await importPlugin(file) });
		} catch (e) {
			throw new RazorRuntime.LoadError(`plug-in ${name}: ${e.message}`);
		}
	}
	return plugins;
}
//}}}
//{{{  main
async function main(argv) {
	const named = [];
	let i = 0;

	//{{{  command line
	for (; i < argv.length; i++) {
		const a = argv[i];

		if (a === '--plugin' && i + 1 < argv.length) {
			named.push(argv[++i]);
		} else if (a.startsWith('--plugin=')) {
			named.push(a.slice(9));
		} else if (a === '--help' || a === '-h') {
			writeAll(1, Buffer.from(USAGE));
			process.exit(0);
		} else if (a === '--') {
			i++;
			break;
		} else if (a.startsWith('-') && a !== '-') {
			say(a === '--plugin' ? '--plugin needs a file name' : 'unknown option ' + a);
			writeAll(2, Buffer.from(USAGE));
			process.exit(STATUS_USAGE);
		} else {
			break;
		}
	}
	if (i >= argv.length) {
		writeAll(2, Buffer.from(USAGE));
		process.exit(STATUS_USAGE);
	}
	//}}}

	const file = argv[i];
	/*
	 * The program sees the name it was started under: the driver's
	 * launcher script runs "NAME" as "NAME.wasm", or names it in
	 * RAZOR_WASM_NAME when it was started through a symbolic link (the
	 * module is beside the file the link leads to).
	 */
	const args = [process.env.RAZOR_WASM_NAME || file.replace(/\.wasm$/, ''), ...argv.slice(i + 1)];
	const env = { ...process.env, PWD: process.cwd() };
	delete env.RAZOR_WASM_NAME;
	let module, wasi, plugins = [];

	//{{{  ways out other than the program's own
	signalHandlers(true);
	process.on('exit', restoreTerminal);
	/* something went wrong in the host itself (in this file, in a timer of a plug-in): the program cannot go on */
	const hostFailed = (e) => {
		if (rt !== null && !rt.dead) {
			/* as for a trap: the message on a line of its own, the plug-ins told, then out through leave () */
			rt.fail(e instanceof Error ? e : new Error(String(e)));
		}
		say('fatal: ' + (e && e.message ? e.message : e));
		leave(RazorRuntime.STATUS_FATAL);
	};

	process.on('uncaughtException', hostFailed);
	process.on('unhandledRejection', hostFailed);
	process.on('beforeExit', () => {
		/* nothing is left that could call the program again, and it has not ended */
		if (rt !== null && !rt.dead) {
			say('fatal: the program waits for an event that cannot happen any more');
			leave(RazorRuntime.STATUS_FATAL);
		}
	});
	//}}}
	try {
		//{{{  the module
		let bytes;

		try {
			bytes = fs.readFileSync(file);
		} catch (e) {
			throw new RazorRuntime.LoadError(e.code === 'ENOENT' ? 'no such file' : e.message);
		}
		try {
			module = await WebAssembly.compile(bytes);
		} catch (e) {
			throw new RazorRuntime.LoadError('not a WebAssembly module (' + e.message + ')');
		}
		if (needsPlugins(module)) {
			plugins = await loadPlugins(named);
		}
		//}}}
		//{{{  the file system
		/*
		 * node:wasi gives the program the files of this machine.  The
		 * root is preopened, not the current directory: with "." the C
		 * library would silently look up /etc/hosts as ./etc/hosts and
		 * could not reach "..".  The program changes to $PWD itself.
		 */
		const emitWarning = process.emitWarning;

		process.emitWarning = function (warning, ...rest) {
			if (rest[0] === 'ExperimentalWarning' && /WASI/.test(String(warning))) {
				return;
			}
			emitWarning.call(process, warning, ...rest);
		};
		try {
			const { WASI } = await import('node:wasi');

			wasi = new WASI({ version: 'preview1', args, env, preopens: { '/': '/' }, returnOnExit: true });
		} finally {
			process.emitWarning = emitWarning;
		}
		if (typeof wasi.finalizeBindings !== 'function') {
			throw new RazorRuntime.LoadError('this version of node is too old (node:wasi has no finalizeBindings)');
		}
		//}}}

		const fileTypes = new Map();
		const binding = {
			kind: 'node',
			host: { kind: 'node' },
			args,
			env,
			timerFloorUs: 1500,
			/* setImmediate lets input, timers and signals in between two slices; microtasks and message ports do not */
			schedule: (fn) => setImmediate(fn),
			/* C code of the program waits (a poll with a time limit) */
			sleep(ms) {
				cWaits();
				if (ms >= LONG_WAIT_MS) {
					blocking(() => sleep(ms));
				} else {
					sleep(ms);
				}
			},
			write(fd, data) {
				try {
					writeAll(fd, data);
				} catch (e) {
					if (e.code === 'EPIPE') {
						/* the reader has gone: a silent, successful end, as SIGPIPE gives natively */
						rt.exit(0);
						return 0;
					}
					return ERRNO[e.code] || ERRNO.EIO;
				}
				return 0;
			},
			isTerminal: (fd) => tty.isatty(fd),
			fileType(fd) {
				if (!fileTypes.has(fd)) {
					let type = FILETYPE.unknown;

					try {
						const stat = fs.fstatSync(fd);

						type = stat.isFile() ? FILETYPE.file : stat.isCharacterDevice() ? FILETYPE.character : stat.isDirectory() ? FILETYPE.directory : stat.isSocket() ? FILETYPE.socket : FILETYPE.unknown;
					} catch (e) {
						/* not open */
					}
					fileTypes.set(fd, type);
				}
				return fileTypes.get(fd);
			},
			stdinActivate,
			stdinConsumed,
			stdinRead,
			stdinPoll,
			/*
			 * After each slice: the program is back in the host.  When the
			 * keyboard process (or a blocking call like it) waits for
			 * input, it is told from now on when some arrives.
			 */
			afterRun(status, waiting) {
				returned();
				if ((waiting & RazorRuntime.EV.STDIN) && !stdinWatched && (stdinMode === 'tty' || stdinMode === 'stream')) {
					stdinWatch();
				}
			},
			wasi: wasi.getImportObject().wasi_snapshot_preview1,
			instantiated: (instance) => wasi.finalizeBindings(instance),
			exit: leave
		};

		rt = await RazorRuntime.load(module, { binding, plugins });
	} catch (e) {
		if (!(e instanceof RazorRuntime.LoadError)) {
			throw e;
		}
		say(`${file}: ${e.message}`);
		process.exit(RazorRuntime.STATUS_NOLOAD);
	}
	/* the program boots in there (its C constructors included), and the slices that follow end in afterRun */
	rt.start();
	returned();
}

main(process.argv.slice(2));
//}}}
