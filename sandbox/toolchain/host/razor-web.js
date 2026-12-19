/*
 *	razor-web.js -- Razor WebAssembly host: running a program in a page
 *	Copyright (C) 2026 The Razor developers
 *
 *	The browser binding of razor-rt.js: the program's screen and error
 *	output go to a terminal (razor-term.js), its keyboard is that
 *	terminal's, and next to the terminal there is room for whatever
 *	the program creates through plug-ins (canvases and other elements).
 *
 *	No import statement and one export, as the last line (see
 *	razor-rt.js); the runtime and the terminal are handed in by the
 *	page: razor.html, or the page that razor-pack.mjs writes.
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

const RazorWeb = (() => {

//{{{  style
const STYLE_ID = 'razor-web-style';

const STYLE = `
.razor-program { display: inline-flex; flex-direction: column; align-items: stretch; gap: 10px; max-width: 100%; }
.razor-bar { display: flex; align-items: baseline; gap: 12px; font: 13px/1.4 system-ui, sans-serif; }
.razor-name { font-weight: 600; }
.razor-state { flex: 1; opacity: 0.75; }
.razor-state[data-state="failed"] { color: #c0392b; opacity: 1; }
.razor-stop { font: inherit; padding: 2px 12px; }
.razor-stage { display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-start; }
.razor-stage:empty { display: none; }
.razor-stage canvas { display: block; max-width: 100%; }
`;
//}}}
//{{{  function bytesFromBase64(text)
/* the bytes that a base64 text stands for (white space in it does not count) */
function bytesFromBase64(text) {
	if (typeof Uint8Array.fromBase64 === 'function') {
		return Uint8Array.fromBase64(text);
	}

	const binary = atob(text), bytes = new Uint8Array(binary.length);

	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}
//}}}
//{{{  function start(options)
/*
 *	Runs a program in the element options.root and returns, at once,
 *	the object that controls it.  options:
 *
 *	    runtime, Terminal    what razor-rt.js and razor-term.js export
 *	    root                 the element to build in
 *	    wasm                 the module: bytes, a WebAssembly.Module, or
 *	                         a promise of either
 *	    name                 what the program is called (argument 0)
 *	    args, env            further arguments, the environment
 *	    files                [[path, Uint8Array]...]: the read-only
 *	                         files the program finds under "/"
 *	    plugins              plug-in factories, or { file, factory }
 *	    cols, rows           size of the terminal (80 x 25)
 *	    focus                false: the terminal does not take the
 *	                         keyboard by itself when the program
 *	                         starts to read keys
 *	    marker               a second element (besides root) that gets
 *	                         the state attributes
 */
function start(options) {
	const { runtime, Terminal, root } = options;
	const doc = root.ownerDocument, view = doc.defaultView;
	const name = options.name || 'program';
	const bar = doc.createElement('div'), nameLabel = doc.createElement('span'), stateLabel = doc.createElement('span');
	const stopButton = doc.createElement('button'), stage = doc.createElement('div'), termBox = doc.createElement('div');
	let rt = null, stoppedByUser = false, resolveDone;

	//{{{  the page
	if (!doc.getElementById(STYLE_ID)) {
		const style = doc.createElement('style');

		style.id = STYLE_ID;
		style.textContent = STYLE;
		doc.head.appendChild(style);
	}
	root.classList.add('razor-program');
	bar.className = 'razor-bar';
	nameLabel.className = 'razor-name';
	nameLabel.textContent = name;
	stateLabel.className = 'razor-state';
	stateLabel.setAttribute('role', 'status');
	stopButton.className = 'razor-stop';
	stopButton.type = 'button';
	stopButton.textContent = 'Stop';
	stage.className = 'razor-stage';
	termBox.className = 'razor-terminal';
	bar.append(nameLabel, stateLabel, stopButton);
	root.append(bar, stage, termBox);

	const term = Terminal.create(termBox, { cols: options.cols, rows: options.rows });
	//}}}

	const control = {
		/* 'loading', 'running', 'exited' (by itself or stopped; status is the program's) or 'failed' (could not be loaded, trapped) */
		state: 'loading',
		status: null,
		rt: null,
		term,
		root,
		stage,
		/* resolves with the exit status */
		done: new Promise((resolve) => {
			resolveDone = resolve;
		}),
		/* the text on the terminal; all = with the lines that have scrolled off */
		text: (all = false) => term.text(all),
		/* end the program as the interrupt key does */
		stop() {
			if (rt !== null && !rt.dead) {
				stoppedByUser = true;
				rt.exit(0);
			}
		}
	};

	//{{{  state on the page
	/*
	 * The page shows the state, and carries it in the attributes
	 * data-razor-state and data-razor-status, which scripts and tests
	 * can wait for.
	 */
	const show = (state, status, text) => {
		control.state = state;
		control.status = status;
		stateLabel.textContent = text;
		stateLabel.dataset.state = state;
		for (const element of [root, options.marker]) {
			if (element) {
				element.dataset.razorState = state;
				if (status !== null) {
					element.dataset.razorStatus = String(status);
				}
			}
		}
		stopButton.disabled = state !== 'running';
	};
	//}}}
	//{{{  the binding
	const channel = new MessageChannel();
	const queue = [];

	channel.port1.onmessage = () => {
		const fn = queue.shift();

		if (fn) {
			fn();
		}
	};

	/*
	 * The exception that ends the program (rt.exit, a trap) can be
	 * thrown inside a listener of the page that the program made the
	 * page run (a click () in a plug-in function, whose listener calls
	 * stop ()).  The browser catches it there and reports it as an error
	 * of the page, though the program ends as it should: as it leaves
	 * the plug-in function.  Such an exception is not reported.
	 */
	const unwinding = (event) => {
		if (rt !== null && rt.isUnwinding(event.error)) {
			event.preventDefault();
		}
	};

	/* keys that the native terminal driver turns into signals never reach the program */
	const keys = (bytes) => {
		const out = [];

		for (const b of bytes) {
			if (b === 3 || b === 28) {
				/* interrupt, quit: a tidy end with status 0, as natively */
				control.stop();
				return;
			}
			if (b !== 26) {
				out.push(b);
			}
		}
		if (rt !== null && out.length > 0) {
			/* in one piece: the three bytes of an arrow key are there together */
			rt.stdin.push(out);
		}
	};

	const binding = {
		kind: 'browser',
		/*
		 * what plug-ins find in rt.host: the page, the element that programs put their own elements into,
		 * the page's terminal and what makes further ones (razor-term.js)
		 */
		host: { kind: 'browser', window: view, document: doc, root, stage, terminal: term, Terminal },
		args: [name, ...(options.args || [])],
		env: options.env || {},
		files: options.files || [],
		/* below this a browser's timers are no use (nested timers are held back to 4 ms) */
		timerFloorUs: 5000,
		clockResolutionNs: 100000,
		/*
		 * A message is the one zero-delay primitive that neither is
		 * held back like setTimeout (0) nor starves painting and input.
		 * In a hidden tab a timer is right: the browser then slows a
		 * busy program down instead of letting it burn a processor.
		 */
		schedule(fn) {
			if (doc.hidden) {
				view.setTimeout(fn, 0);
			} else {
				queue.push(fn);
				channel.port2.postMessage(0);
			}
		},
		write(fd, data) {
			term.write(data);
			return 0;
		},
		isTerminal: () => true,
		/*
		 * The program asked for a key for the first time: it has a
		 * keyboard process.  Only now is there a cursor, and only now
		 * does the terminal listen to keys.
		 */
		stdinActivate() {
			term.setInputEnabled(true);
			term.setCursorEnabled(true);
			if (options.focus !== false && (doc.activeElement === null || doc.activeElement === doc.body)) {
				term.focus();
			}
		},
		exit(status, fatal) {
			view.removeEventListener('error', unwinding);
			term.setInputEnabled(false);
			term.setCursorEnabled(false);
			term.finish();
			term.onData = null;
			channel.port1.close();
			show(fatal ? 'failed' : 'exited', status, fatal ? 'failed (status ' + status + ')' : stoppedByUser ? 'stopped' : 'exited with status ' + status);
			resolveDone(status);
		}
	};
	//}}}

	term.onData = keys;
	stopButton.addEventListener('click', control.stop);
	show('loading', null, 'loading');

	Promise.resolve(options.wasm).then((wasm) => runtime.load(wasm, { binding, plugins: options.plugins || [] })).then((loaded) => {
		rt = loaded;
		control.rt = rt;
		show('running', null, 'running');
		view.addEventListener('error', unwinding);
		rt.start();
	}).catch((e) => {
		channel.port1.close();
		term.write('razor: ' + name + ': ' + (e && e.message ? e.message : e) + '\n');
		show('failed', runtime.STATUS_NOLOAD, 'cannot run this program');
		resolveDone(runtime.STATUS_NOLOAD);
	});
	return control;
}
//}}}
//{{{  function boot(options)
/*
 *	What a page does to run its one program: start () with the pieces
 *	the page carries.  options as for start (), and in addition
 *
 *	    config          an object, or the element holding it as JSON,
 *	                    with name, title, args, env, cols, rows
 *	    wasm            may also be an element whose text is the module
 *	                    in base64
 *	    fileElements    elements whose text is a file in base64 and
 *	                    whose data-path attribute is its name
 *
 *	The address of the page can add arguments (?arg=A&arg=B) and set
 *	the size of the terminal (cols=N, rows=N: whole numbers from 2 to
 *	1000, as razor-pack.mjs takes them; another value is ignored, and
 *	the terminal says so).  The control object is left in window.razor,
 *	and the state attributes are also put on the document element.  A
 *	page whose program cannot even be started shows why instead, and
 *	its state is "failed"; then there is no control object (null).
 */
function boot(options) {
	const root = options.root, doc = root.ownerDocument, view = doc.defaultView;
	const query = new URLSearchParams(view.location.search);
	const notes = [];

	try {
		const config = { ...(options.config && options.config.nodeType === 1 ? JSON.parse(options.config.textContent) : options.config) };
		const files = [...(options.files || [])];
		/* the size the address gives, if it is one */
		const size = (key) => {
			const text = query.get(key), n = Number(text);

			if (text === null) {
				return config[key];
			}
			if (!Number.isInteger(n) || n < 2 || n > 1000) {
				notes.push(`razor: ?${key}=${text}: not a size from 2 to 1000, ignored\n`);
				return config[key];
			}
			return n;
		};
		let wasm = options.wasm;

		if (wasm && wasm.nodeType === 1) {
			wasm = bytesFromBase64(wasm.textContent);
		}
		for (const element of options.fileElements || []) {
			files.push([element.dataset.path, bytesFromBase64(element.textContent)]);
		}
		if (config.title) {
			doc.title = config.title;
		}
		view.razor = start({
			...config,
			...options,
			wasm,
			files,
			args: [...(config.args || []), ...query.getAll('arg')],
			cols: size('cols'),
			rows: size('rows'),
			marker: doc.documentElement
		});
	} catch (e) {
		root.textContent = 'razor: ' + (e && e.message ? e.message : e);
		root.dataset.razorState = 'failed';
		doc.documentElement.dataset.razorState = 'failed';
		return null;
	}
	/* before anything of the program, which is not even loaded yet */
	for (const note of notes) {
		view.razor.term.write(note);
	}
	return view.razor;
}
//}}}

return { start, boot, bytesFromBase64 };

})();

export default RazorWeb;
