// The occam sandbox: files, an editor, the toolchain and a running program,
// all in the page.  See ../README.md for the parts.

import { createBuilder } from '../driver/client.js';
import { openStore } from './store.js';
import { createRunner } from './runner.js';
import { OCCAM, defineThemes, registerOccam } from './occam-monaco.js';
import { zip } from './zip.js';

const base = new URL('..', import.meta.url);
const root = document.getElementById('sandbox');
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
	const e = Object.assign(document.createElement(tag), props);

	e.append(...children);
	return e;
};
const at = (name) => new URL(name, base).href;
const URLS = {
	toolchain: root.dataset.toolchain || at('toolchain/'),
	monaco: root.dataset.monaco || at('vendor/monaco/vs'),
	examples: at('examples/')
};
const SOURCE = /\.(occ|inc|module)$/;
const WORKSPACE = 'workspace';

/* files: { path: text }; open: the tabs; active: the tab shown; mains: { project: path } as the user chose them */
let ws = { files: {}, open: [], active: null, mains: {}, debug: false };
let store, monaco, editor, builder, runner, examples = [];
let running = null, building = false;
/* the example that was asked for and whose files have yet to arrive: { name, replace, promise, text, before }, or null */
let opening = null;
/* the compiler: 'loading' (fetched in the background from the moment the page opens), 'ready' or 'failed' */
const compiler = { state: 'loading', done: 0, total: 0, message: '', waiting: null };
const models = new Map();

//{{{  small things
const projectOf = (path) => (path.includes('/') ? path.slice(0, path.indexOf('/')) : '');
const inProject = (project) => Object.keys(ws.files).filter((p) => projectOf(p) === project).sort();
const relative = (path) => (projectOf(path) ? path.slice(projectOf(path).length + 1) : path);
const status = (text, kind = '') => {
	$('sbx-status').textContent = text;
	$('sbx-status').dataset.kind = kind;
};
let saveTimer = null;
const save = () => {
	clearTimeout(saveTimer);
	saveTimer = setTimeout(() => store.set(WORKSPACE, ws).catch(() => status('Could not save the workspace in this browser.', 'error')), 400);
};
const validName = (name) => /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(name) && !name.split('/').some((p) => p === '.' || p === '..' || p.startsWith('.razor'));
//}}}
//{{{  dialogs
const dialog = $('sbx-dialog');

/* ask for a line of text; gives it, or null */
function ask(title, label, value = '', check = () => '') {
	return new Promise((resolve) => {
		const input = el('input', { type: 'text', value, className: 'sbx-input', spellcheck: false });
		const problem = el('p', { className: 'sbx-problem' });
		const form = el('form', { method: 'dialog' }, el('h2', { textContent: title }), el('label', {}, label, input), problem,
			el('div', { className: 'sbx-buttons' }, el('button', { type: 'button', className: 'btn small ghost', textContent: 'Cancel', onclick: () => dialog.close() }),
				el('button', { type: 'submit', className: 'btn small', textContent: 'OK' })));
		let answer = null;

		form.addEventListener('submit', (e) => {
			const wrong = check(input.value.trim());

			if (wrong) {
				e.preventDefault();
				problem.textContent = wrong;
			} else {
				answer = input.value.trim();
			}
		});
		dialog.replaceChildren(form);
		dialog.onclose = () => resolve(answer);
		dialog.showModal();
		input.select();
	});
}

function confirmBox(title, text, action) {
	return new Promise((resolve) => {
		let answer = false;
		const form = el('form', { method: 'dialog' }, el('h2', { textContent: title }), el('p', { textContent: text }),
			el('div', { className: 'sbx-buttons' }, el('button', { type: 'button', className: 'btn small ghost', textContent: 'Cancel', onclick: () => dialog.close() }),
				el('button', { type: 'submit', className: 'btn small', textContent: action, onclick: () => { answer = true; } })));

		dialog.replaceChildren(form);
		dialog.onclose = () => resolve(answer);
		dialog.showModal();
	});
}
//}}}
//{{{  the compiler on its way
/* what is known of the fetch: a fraction, or null while there is nothing to count */
const fraction = () => (compiler.total > 0 && compiler.done < compiler.total ? compiler.done / compiler.total : null);
const progressText = () => {
	const f = fraction();

	return f !== null ? `Fetching the compiler: ${Math.round(f * 100)}%` : compiler.total > 0 ? 'Starting the compiler…' : 'Fetching the compiler…';
};

/* the strip under the toolbar: how far the compiler is, or that something is being worked on */
function showProgress() {
	const strip = $('sbx-progress'), f = fraction();
	const busy = building || compiler.state === 'loading';

	strip.hidden = !busy;
	strip.classList.toggle('is-sweeping', busy && (building || f === null));
	strip.firstElementChild.style.width = !building && f !== null ? `${Math.max(2, f * 100)}%` : '';
	if (compiler.state === 'loading' && !building) {
		status(progressText() + ' You can edit meanwhile.', 'busy');
	}
	if (compiler.waiting) {
		compiler.waiting.update();
	}
}

/*
 * Run was pressed before the compiler is there: say so where it cannot be
 * missed, and wait.  Gives true when the compiler is ready, false when the
 * user gave up or the compiler could not be fetched.
 */
function waitForCompiler() {
	return new Promise((resolve) => {
		const bar = el('progress', { className: 'sbx-meter', max: 1 }), text = el('p', { className: 'sbx-meter-text' });
		const form = el('form', { method: 'dialog' }, el('h2', { textContent: 'Getting the compiler ready' }),
			el('p', { textContent: 'Your program will run as soon as the compiler has arrived. It is fetched once (about 2 MB); your browser keeps it for next time.' }),
			bar, text,
			el('div', { className: 'sbx-buttons' }, el('button', { type: 'submit', className: 'btn small ghost', textContent: 'Cancel' })));
		const done = (ready) => {
			if (compiler.waiting) {
				compiler.waiting = null;
				dialog.onclose = null;
				dialog.close();
				resolve(ready);
			}
		};

		compiler.waiting = {
			update() {
				const f = fraction();

				if (compiler.state !== 'loading') {
					done(compiler.state === 'ready');
					return;
				}
				if (f === null) {
					bar.removeAttribute('value');
				} else {
					bar.value = f;
				}
				text.textContent = progressText();
			}
		};
		dialog.replaceChildren(form);
		dialog.onclose = () => done(false);
		dialog.showModal();
		compiler.waiting.update();
	});
}
//}}}
//{{{  files and the editor
function modelOf(path) {
	if (!models.has(path)) {
		const model = monaco.editor.createModel(ws.files[path], SOURCE.test(path) ? OCCAM : 'plaintext', monaco.Uri.parse('file:///' + path));

		model.onDidChangeContent(() => {
			ws.files[path] = model.getValue();
			save();
		});
		models.set(path, model);
	}
	return models.get(path);
}

function dropModel(path) {
	if (models.has(path)) {
		models.get(path).dispose();
		models.delete(path);
	}
}

function show(path, line = 0) {
	if (!(path in ws.files)) {
		return;
	}
	if (!ws.open.includes(path)) {
		ws.open.push(path);
	}
	ws.active = path;
	editor.setModel(modelOf(path));
	if (line > 0) {
		editor.revealLineInCenter(line);
		editor.setPosition({ lineNumber: line, column: 1 });
	}
	editor.focus();
	render();
	save();
}

function closeTab(path) {
	const i = ws.open.indexOf(path);

	if (i < 0) {
		return;
	}
	ws.open.splice(i, 1);
	if (ws.active === path) {
		ws.active = ws.open[Math.min(i, ws.open.length - 1)] || null;
		editor.setModel(ws.active ? modelOf(ws.active) : null);
	}
	render();
	save();
}

function putFile(path, text) {
	ws.files[path] = text;
	if (models.has(path)) {
		models.get(path).setValue(text);
	}
}

function removeFile(path) {
	closeTab(path);
	dropModel(path);
	delete ws.files[path];
	for (const [project, main] of Object.entries(ws.mains)) {
		if (main === path) {
			delete ws.mains[project];
		}
	}
}

async function newFile() {
	const project = ws.active ? projectOf(ws.active) : '';
	const name = await ask('New file', 'Name (a folder/name puts it in a project of its own)', project ? `${project}/new.occ` : 'new.occ',
		(n) => (!validName(n) ? 'Use letters, digits, ".", "-" and "_", with "/" between folders.' : n in ws.files ? 'There is a file of that name already.' : ''));

	if (name) {
		ws.files[name] = name.endsWith('.occ')
			? '#INCLUDE "course.module"\n\nPROC main (CHAN BYTE keyboard?, screen!, error!)\n  out.string ("Hello*n", 0, screen!)\n:\n' : '';
		show(name);
	}
}

async function renameFile(path) {
	const name = await ask('Rename', 'New name', path,
		(n) => (!validName(n) ? 'Use letters, digits, ".", "-" and "_", with "/" between folders.' : n !== path && n in ws.files ? 'There is a file of that name already.' : ''));

	if (name && name !== path) {
		const wasOpen = ws.open.indexOf(path), wasActive = ws.active === path, wasMain = ws.mains[projectOf(path)] === path;
		const text = ws.files[path];

		removeFile(path);
		ws.files[name] = text;
		if (wasMain) {
			ws.mains[projectOf(name)] = name;
		}
		if (wasOpen >= 0) {
			ws.open.splice(Math.min(wasOpen, ws.open.length), 0, name);
		}
		if (wasActive) {
			show(name);
		}
		render();
		save();
	}
}

async function deleteFile(path) {
	if (await confirmBox('Delete', `Delete ${path}? This cannot be undone.`, 'Delete')) {
		removeFile(path);
		render();
		save();
	}
}
//}}}
//{{{  what is on the page
function render() {
	//{{{  the files, a fold for each project
	const projects = [...new Set(Object.keys(ws.files).map(projectOf))].sort();
	const list = $('sbx-files-list');

	list.replaceChildren(...projects.map((project) => {
		const main = mainOf(project);
		const rows = inProject(project).map((path) => {
			const isMain = path === main;
			const row = el('li', { className: 'sbx-file' + (path === ws.active ? ' is-active' : '') },
				el('button', { type: 'button', className: 'sbx-file-name', textContent: relative(path), title: path, onclick: () => show(path) }),
				...(path.endsWith('.occ') ? [el('button', { type: 'button', className: 'sbx-file-act sbx-main' + (isMain ? ' is-main' : ''), textContent: isMain ? 'main' : 'set main',
					title: isMain ? 'Run starts from this file' : 'Make this the file that Run starts from',
					onclick: () => { ws.mains[project] = path; render(); save(); } })] : []),
				el('button', { type: 'button', className: 'sbx-file-act', textContent: 'rename', onclick: () => renameFile(path) }),
				el('button', { type: 'button', className: 'sbx-file-act', textContent: 'delete', onclick: () => deleteFile(path) }));

			return row;
		});

		if (project === '') {
			return el('ul', { className: 'sbx-project plain' }, ...rows);
		}
		return el('details', { className: 'sbx-project fold', open: true }, el('summary', {}, el('span', { textContent: project })), el('ul', { className: 'plain' }, ...rows));
	}));
	//}}}
	//{{{  the tabs
	$('sbx-tabs').replaceChildren(...ws.open.map((path) => el('div', { className: 'sbx-tab' + (path === ws.active ? ' is-active' : ''), role: 'tab' },
		el('button', { type: 'button', className: 'sbx-tab-name', textContent: path, onclick: () => show(path) }),
		el('button', { type: 'button', className: 'sbx-tab-close', textContent: '×', title: `Close ${path}`, ariaLabel: `Close ${path}`, onclick: () => closeTab(path) }))));
	$('sbx-editor-empty').hidden = ws.active !== null;
	//}}}
	$('sbx-run').disabled = building || compiler.state === 'failed' || compiler.waiting !== null || !Object.keys(ws.files).some((p) => p.endsWith('.occ'));
	$('sbx-run').textContent = building ? 'Compiling…' : '\u25B6 Run';
	$('sbx-run').classList.toggle('is-busy', building);
	$('sbx-stop').disabled = running === null;
	showProgress();
}

function showPane(name) {
	for (const pane of ['program', 'build']) {
		$(`sbx-${pane}`).hidden = pane !== name;
		$(`sbx-tab-${pane}`).setAttribute('aria-selected', String(pane === name));
	}
}
//}}}
//{{{  build and run
const USE = /^[ \t]*#USE[ \t]+"([^"]+)"/gm;

/* the file that Run starts from: the user's choice, or the file that no other file of the project uses */
function mainOf(project) {
	if (ws.mains[project] in ws.files) {
		return ws.mains[project];
	}

	const sources = inProject(project).filter((p) => p.endsWith('.occ'));
	const used = new Set();

	for (const path of inProject(project)) {
		for (const m of ws.files[path].matchAll(USE)) {
			used.add(m[1].replace(/\.(tce|lib)$/, '').split('/').pop() + '.occ');
		}
	}

	const tops = sources.filter((p) => !used.has(p.split('/').pop()));

	if (ws.active && projectOf(ws.active) === project && tops.includes(ws.active)) {
		return ws.active;
	}
	return tops[0] || sources[0] || null;
}

function stopProgram() {
	if (running) {
		running.remove();
		running = null;
		$('sbx-program').replaceChildren(el('p', { className: 'sbx-empty', textContent: 'Stopped.' }));
		status('Stopped.');
		render();
	}
}

async function run() {
	/*
	 * An example that was just asked for is what Run is meant for: wait
	 * until it is there, and do not start what was on show before it.
	 */
	for (let pending = opening; pending; pending = (opening === pending) ? null : opening) {
		try {
			await pending.promise;
		} catch (e) {
			/* it could not be fetched, and the status says so */
			return;
		}
	}

	const project = ws.active ? projectOf(ws.active) : projectOf(Object.keys(ws.files)[0] || '');
	const main = mainOf(project);

	if (building || main === null || compiler.waiting || compiler.state === 'failed') {
		return;
	}
	if (compiler.state === 'loading') {
		const waiting = waitForCompiler();

		render();

		const ready = await waiting;

		render();
		if (!ready) {
			return;
		}
	}
	stopProgram();
	building = true;
	render();

	const prefix = project ? project + '/' : '';
	const files = Object.fromEntries(inProject(project).map((p) => [relative(p), ws.files[p]]));
	const log = [];
	const started = performance.now();

	status(`Compiling ${relative(main)}…`, 'busy');
	$('sbx-log').textContent = '';

	let result;

	try {
		result = await builder.build({ files, main: relative(main), options: { debug: ws.debug }, onLog: (text) => {
			log.push('$ ' + text);
			status(`Compiling ${relative(main)}: ${text.split(' ')[0]}…`, 'busy');
		} });
	} catch (e) {
		result = { ok: false, wasm: null, output: String(e.message || e), diagnostics: [{ severity: 'error', file: relative(main), line: 0, message: String(e.message || e) }] };
	}
	building = false;
	showProgress();

	//{{{  what the compiler said: marks in the editor, and a list
	const byFile = new Map();

	for (const d of result.diagnostics) {
		const path = prefix + d.file;

		if (!byFile.has(path)) {
			byFile.set(path, []);
		}
		byFile.get(path).push(d);
	}
	for (const [path, model] of models) {
		const list = byFile.get(path) || [];

		monaco.editor.setModelMarkers(model, 'occ21', list.filter((d) => d.line > 0).map((d) => ({
			severity: d.severity === 'error' ? monaco.MarkerSeverity.Error : monaco.MarkerSeverity.Warning, message: d.message,
			startLineNumber: Math.min(d.line, model.getLineCount()), startColumn: model.getLineFirstNonWhitespaceColumn(Math.min(d.line, model.getLineCount())) || 1,
			endLineNumber: Math.min(d.line, model.getLineCount()), endColumn: model.getLineMaxColumn(Math.min(d.line, model.getLineCount()))
		})));
	}

	const errors = result.diagnostics.filter((d) => d.severity === 'error'), warnings = result.diagnostics.length - errors.length;

	$('sbx-problems').replaceChildren(...result.diagnostics.map((d) => el('li', { className: `sbx-diag is-${d.severity}` },
		el('button', { type: 'button', textContent: `${d.file}${d.line ? ':' + d.line : ''}`, onclick: () => show(prefix + d.file, d.line) }),
		el('span', { textContent: d.message }))));
	$('sbx-log').textContent = log.join('\n') + (result.output ? '\n\n' + result.output : '');
	$('sbx-tab-build').textContent = result.diagnostics.length ? `Build (${errors.length ? errors.length + ' error' + (errors.length > 1 ? 's' : '') : warnings + ' warning' + (warnings > 1 ? 's' : '')})` : 'Build';
	//}}}

	if (!result.ok) {
		status(`${relative(main)} did not compile: ${errors.length} error${errors.length === 1 ? '' : 's'}.`, 'error');
		showPane('build');
		if (errors[0] && errors[0].line > 0 && (prefix + errors[0].file) in ws.files) {
			show(prefix + errors[0].file, errors[0].line);
		}
		render();
		return;
	}

	const took = performance.now() - started;
	/* a program is usually ready in a few hundredths of a second */
	const taken = took < 950 ? `${Math.max(1, Math.round(took / 10) * 10)} ms` : `${(took / 1000).toFixed(1)} s`;
	const dark = getComputedStyle(document.documentElement).colorScheme.includes('dark');

	showPane('program');
	running = runner.run($('sbx-program'), result.wasm, {
		name: relative(main).replace(/\.occ$/, ''),
		style: dark ? 'color: #ddd; background: #1d1e19; color-scheme: dark;' : 'color: #222; background: #fffdf8;',
		onState(state, code) {
			if (state === 'running') {
				status(`Compiled in ${taken}. Running ${relative(main)}.`, 'ok');
			} else if (state === 'exited' || state === 'failed') {
				status(state === 'failed' ? `${relative(main)} failed (status ${code}).` : `${relative(main)} ended${code ? ` with status ${code}` : ''}.`, state === 'failed' || code ? 'error' : '');
				/* the frame stays, with what the program wrote, until the next run */
				$('sbx-stop').disabled = true;
			}
		}
	});
	render();
}
//}}}
//{{{  examples, import, export
/*
 * Open an example: at once if it is in the workspace already (unless it is
 * to be put back as it was), else when its files have been fetched.  Until
 * then it is `opening': Run waits for it, and asking for another example
 * takes its place, so that the one asked for last is the one that opens.
 * Gives true when the example is on show, false when another took its place.
 */
function loadExample(example, { replace = false } = {}) {
	const existing = inProject(example.name);

	if (existing.length > 0 && !replace) {
		stopOpening();
		show(existing.includes(`${example.name}/${example.main}`) ? `${example.name}/${example.main}` : existing[0]);
		return Promise.resolve(true);
	}
	if (opening && opening.name === example.name && opening.replace === replace) {
		/* asked for twice */
		return opening.promise;
	}

	const before = opening ? opening.before : { text: $('sbx-status').textContent, kind: $('sbx-status').dataset.kind || '' };
	const mine = { name: example.name, replace, promise: null, text: `Opening \u201c${example.title}\u201d\u2026`, before };

	mine.promise = (async () => {
		try {
			const texts = await Promise.all(example.files.map(async (file) => {
				const response = await fetch(new URL(`${example.name}/${file}`, URLS.examples));

				if (!response.ok) {
					throw new Error(`${file}: ${response.status}`);
				}
				return response.text();
			}));

			if (opening !== mine) {
				return false;
			}
			example.files.forEach((file, i) => putFile(`${example.name}/${file}`, texts[i]));
			ws.mains[example.name] = `${example.name}/${example.main}`;
			stopOpening();
			show(`${example.name}/${example.main}`);
			return true;
		} finally {
			if (opening === mine) {
				stopOpening();
			}
		}
	})();
	opening = mine;
	status(mine.text, 'busy');
	return mine.promise;
}

/* nothing is on its way any more: the status says what it said before, unless something else has spoken since */
function stopOpening() {
	const was = opening;

	opening = null;
	if (was && $('sbx-status').textContent === was.text) {
		status(was.before.text, was.before.kind);
	}
}

/*
 * A link from another page asks for an example: playground.html#example=NAME
 * opens it, and with &run runs it too.  The request is then taken out of the
 * address, so that reloading the page does not repeat it.
 */
async function followLink() {
	const asked = new URLSearchParams(location.hash.slice(1)), name = asked.get('example');

	if (name === null) {
		return false;
	}
	history.replaceState(null, '', location.pathname + location.search);

	const example = examples.find((x) => x.name === name);

	if (!example) {
		status(`There is no example called "${name}".`, 'error');
		return false;
	}
	let opened;

	try {
		opened = await loadExample(example);
	} catch (e) {
		status(`Could not load the example: ${e.message}`, 'error');
		return false;
	}
	if (opened && asked.has('run')) {
		run();
	}
	return opened;
}

function chooseExample() {
	const item = (x) => {
		const loaded = inProject(x.name).length > 0;

		return el('li', {}, el('button', { type: 'button', className: 'sbx-example', onclick: () => { dialog.close(); loadExample(x).catch((e) => status(`Could not load the example: ${e.message}`, 'error')); } },
			el('strong', { textContent: x.title }), el('span', { textContent: x.about })),
		...(loaded ? [el('button', { type: 'button', className: 'btn small ghost', textContent: 'Reset', title: 'Put the example back as it was, losing your changes to it',
			onclick: () => { dialog.close(); loadExample(x, { replace: true }).catch((e) => status(`Could not load the example: ${e.message}`, 'error')); } })] : []));
	};
	const groups = [...new Set(examples.map((x) => x.group || ''))];
	const lists = groups.flatMap((group) => [...(group ? [el('h3', { textContent: group })] : []),
		el('ul', { className: 'sbx-examples plain' }, ...examples.filter((x) => (x.group || '') === group).map(item))]);

	dialog.replaceChildren(el('form', { method: 'dialog' }, el('h2', { textContent: 'Examples' }),
		el('p', { className: 'muted', textContent: 'Each example opens as a project of its own, beside your files.' }),
		el('div', { className: 'sbx-example-groups' }, ...lists),
		el('div', { className: 'sbx-buttons' }, el('button', { type: 'submit', className: 'btn small ghost', textContent: 'Close' }))));
	dialog.onclose = null;
	dialog.showModal();
}

async function importFiles(fileList) {
	const project = ws.active ? projectOf(ws.active) : '';
	let last = null;

	for (const file of fileList) {
		/* a chosen folder comes with its own name in front: that is the project */
		const given = (file.webkitRelativePath || file.name).replace(/[^A-Za-z0-9._/-]/g, '_');
		const path = file.webkitRelativePath ? given : (project ? `${project}/${given}` : given);

		if (!validName(path) || file.size > 2000000) {
			status(`${file.name} was not imported (${file.size > 2000000 ? 'it is larger than 2 MB' : 'its name cannot be used'}).`, 'error');
			continue;
		}
		putFile(path, await file.text());
		last = path;
	}
	if (last) {
		show(last);
	}
}

function download(blob, name) {
	const a = el('a', { href: URL.createObjectURL(blob), download: name });

	document.body.append(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
//}}}

//{{{  start
async function start() {
	status('Loading the editor…', 'busy');
	//{{{  the toolchain, in the background from now on: the page is usable before it is there
	const parts = {};
	const toolchain = (async () => {
		try {
			runner = await createRunner(new URL('host/', URLS.toolchain));
			builder = createBuilder({ toolchain: URLS.toolchain, onProgress({ part, done, total }) {
				/* the parts arrive side by side: what is shown is all of them together, when the size of each is known */
				parts[part] = { done, total };
				compiler.done = Object.values(parts).reduce((n, p) => n + p.done, 0);
				compiler.total = Object.values(parts).every((p) => p.total > 0) ? Object.values(parts).reduce((n, p) => n + p.total, 0) : 0;
				showProgress();
			} });
			await builder.ready;
			compiler.state = 'ready';
			status(!store || store.persistent ? 'Ready. Ctrl+Enter (⌘+Enter) runs the program.' : 'Ready. This browser window will not remember your files: export them before you leave.');
		} catch (e) {
			compiler.state = 'failed';
			compiler.message = e.message;
			status(`The compiler is not available here (${e.message}). You can still edit and export files.`, 'error');
		}
	})();
	//}}}
	store = await openStore();
	ws = { ...ws, ...(await store.get(WORKSPACE).catch(() => null) || {}) };
	ws.open = ws.open.filter((p) => p in ws.files);
	if (!(ws.active in ws.files)) {
		ws.active = ws.open[0] || null;
	}

	//{{{  the editor
	await new Promise((resolve, reject) => {
		const script = el('script', { src: URLS.monaco + '/loader.js', onload: resolve, onerror: () => reject(new Error('the editor could not be loaded')) });

		document.head.append(script);
	});
	window.require.config({ paths: { vs: URLS.monaco } });
	monaco = await new Promise((resolve, reject) => window.require(['vs/editor/editor.main'], () => resolve(window.monaco), reject));
	registerOccam(monaco);
	editor = monaco.editor.create($('sbx-editor'), {
		model: null, theme: defineThemes(monaco), automaticLayout: true, fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--mono'),
		fontSize: 14, tabSize: 2, insertSpaces: true, detectIndentation: false, minimap: { enabled: false }, scrollBeyondLastLine: false,
		showFoldingControls: 'always', renderWhitespace: 'boundary', fixedOverflowWidgets: true
	});
	editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, run);
	/* the site's own switch between light and dark, and the system's */
	const retheme = () => monaco.editor.setTheme(defineThemes(monaco));

	new MutationObserver(retheme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
	matchMedia('(prefers-color-scheme: dark)').addEventListener('change', retheme);
	//}}}
	//{{{  the buttons
	$('sbx-run').addEventListener('click', run);
	$('sbx-stop').addEventListener('click', stopProgram);
	$('sbx-new').addEventListener('click', newFile);
	$('sbx-examples').addEventListener('click', chooseExample);
	$('sbx-import').addEventListener('click', () => $('sbx-file').click());
	$('sbx-file').addEventListener('change', (e) => {
		importFiles(Array.from(e.target.files)).then(() => { e.target.value = ''; render(); save(); });
	});
	$('sbx-export').addEventListener('click', () => download(zip(ws.files), 'occam-sandbox.zip'));
	$('sbx-debug').checked = ws.debug;
	$('sbx-debug').addEventListener('change', (e) => { ws.debug = e.target.checked; save(); });
	$('sbx-tab-program').addEventListener('click', () => showPane('program'));
	$('sbx-tab-build').addEventListener('click', () => showPane('build'));
	document.addEventListener('keydown', (e) => {
		if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !dialog.open) {
			e.preventDefault();
			run();
		}
	});
	//}}}
	//{{{  the divider between the editor and the output
	const split = $('sbx-split');

	split.addEventListener('pointerdown', (e) => {
		const body = split.parentElement, move = (m) => {
			const box = body.getBoundingClientRect();

			body.style.setProperty('--sbx-out', Math.max(240, Math.min(box.width - 420, box.right - m.clientX)) + 'px');
		};

		split.setPointerCapture(e.pointerId);
		split.addEventListener('pointermove', move);
		split.addEventListener('pointerup', () => split.removeEventListener('pointermove', move), { once: true });
	});
	//}}}

	examples = await fetch(new URL('index.json', URLS.examples)).then((r) => (r.ok ? r.json() : [])).catch(() => []);
	if (await followLink()) {
		/* the example that the link asked for is on show */
	} else if (opening) {
		/* another example was asked for meanwhile, and is on its way */
	} else if (Object.keys(ws.files).length === 0 && examples.length > 0) {
		await loadExample(examples[0]).catch(() => {});
	} else if (ws.active) {
		show(ws.active);
	}
	window.addEventListener('hashchange', () => followLink().then(render));
	render();

	await toolchain;
	render();
}

start().catch((e) => status(`The sandbox could not start: ${e.message}`, 'error'));
//}}}
