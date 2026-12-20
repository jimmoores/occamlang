// What the tests of the toolchain share: reading a project from disk, and
// judging the result of a build by running the program under node.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const here = path.dirname(fileURLToPath(import.meta.url));
export const toolchainDir = path.join(here, '..', 'toolchain');

/* the toolchain as the node tests use it: the parts from disk */
export async function loadToolchain() {
	const { createToolchain } = await import('../driver/razor.js');
	const { default: linker } = await import('../toolchain/host/razor-link.js');
	const load = (name) => new Uint8Array(fs.readFileSync(path.join(toolchainDir, name)));

	return createToolchain({
		occ21: await WebAssembly.compile(load('occ21.wasm')), tranx86: await WebAssembly.compile(load('tranx86.wasm')),
		sysroot: load('sysroot.tar'), image: load('razor-image.wasm'), linker
	});
}

const out = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'sandbox-test-'));

/* the files of a test case: a directory of test/programs, or one file of it */
export function project(c) {
	const dir = path.join(here, 'programs', c.dir || ''), files = {};
	const walk = (d, prefix) => {
		for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			if (e.isDirectory()) {
				walk(path.join(d, e.name), prefix + e.name + '/');
			} else {
				files[prefix + e.name] = fs.readFileSync(path.join(d, e.name), 'utf8');
			}
		}
	};

	if (c.dir) {
		walk(dir, '');
	} else if (fs.existsSync(path.join(dir, c.main))) {
		files[c.main] = fs.readFileSync(path.join(dir, c.main), 'utf8');
	}
	return { files, main: c.main, options: c.options || {} };
}

/*
 * Run a program under node.  input: what it reads; open: its input does not
 * end after that (a keyboard that nobody types on); limit: it is stopped after
 * so many milliseconds.
 */
function runProgram(file, { input = '', open = false, limit = 60000 }) {
	return new Promise((resolve) => {
		const child = spawn(process.execPath, [path.join(toolchainDir, 'host', 'razor-node.mjs'), file], { stdio: ['pipe', 'pipe', 'pipe'] });
		const ran = { stdout: '', stderr: '', status: null, error: null };
		const timer = setTimeout(() => child.kill('SIGKILL'), limit);

		child.stdout.setEncoding('utf8').on('data', (d) => { ran.stdout += d; });
		child.stderr.setEncoding('utf8').on('data', (d) => { ran.stderr += d; });
		child.stdin.on('error', () => {});
		child.on('error', (e) => { ran.error = e; });
		child.on('close', (status) => {
			clearTimeout(timer);
			ran.status = status;
			resolve(ran);
		});
		if (open) {
			child.stdin.write(input);
		} else {
			child.stdin.end(input);
		}
	});
}

/* what is wrong with the result R of building the case C: a list of texts, empty when nothing is */
export async function judge(c, r, tag = 'node') {
	const wrong = [];

	if (c.fails) {
		if (r.ok) {
			wrong.push('it built');
		}
		if (!r.diagnostics.some((d) => d.severity === 'error' && (c.fails.file === undefined || d.file === c.fails.file)
			&& (c.fails.line === undefined || d.line === c.fails.line) && c.fails.message.test(d.message))) {
			wrong.push('diagnostics ' + JSON.stringify(r.diagnostics));
		}
		return wrong;
	}
	if (!r.ok) {
		wrong.push('it did not build: ' + JSON.stringify(r.diagnostics.filter((d) => d.severity === 'error').slice(0, 4)) + (process.env.VERBOSE ? '\n' + r.output : ''));
		return wrong;
	}

	const file = path.join(out, `${tag}-${c.name}.wasm`);

	fs.writeFileSync(file, r.wasm);

	const ran = await runProgram(file, { input: c.input, open: c.open, limit: c.endless || 60000 });

	if (c.stdout !== undefined && !(c.stdout instanceof RegExp ? c.stdout.test(ran.stdout) : ran.stdout === c.stdout)) {
		wrong.push('stdout ' + JSON.stringify(ran.stdout));
	}
	if (c.stderr !== undefined && !c.stderr.test(ran.stderr)) {
		wrong.push('stderr ' + JSON.stringify(ran.stderr));
	}
	/* a program that never ends is stopped after a while: what counts is what it wrote until then */
	if (!c.endless && ran.status !== (c.status || 0)) {
		wrong.push(`status ${ran.status}` + (ran.error ? ` (${ran.error.message})` : '') + ` stderr ${JSON.stringify(ran.stderr)}`);
	}
	if (c.libraries && JSON.stringify(r.libraries) !== JSON.stringify(c.libraries)) {
		wrong.push('libraries ' + JSON.stringify(r.libraries));
	}
	return wrong;
}

export function report(c, r, ms, wrong, tag = '') {
	console.log(`${wrong.length ? 'FAIL' : 'PASS'}  ${tag}${c.name}  (${ms} ms${r.wasm ? `, ${r.wasm.length} bytes` : ''})${wrong.length ? '\n      ' + wrong.join('\n      ') : ''}`);
}
