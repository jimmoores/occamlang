// Build every example of examples/index.json with the toolchain under node,
// and run those that only need a terminal, to see that they still say what
// they should.  usage: node test/examples.mjs [PATTERN]

import fs from 'node:fs';
import path from 'node:path';
import * as clang from '@yowasp/clang';
import { createToolchain } from '../driver/razor.js';
import { yowaspCompiler } from '../driver/cc-yowasp.js';
import { here, judge, report, toolchainDir } from './common.mjs';

const dir = path.join(here, '..', 'examples');
const index = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
const squares = (n) => new RegExp(Array.from({ length: n }, (_, i) => `\\s+${(i + 1) * (i + 1)}\\r?\\n`).join(''));
const numbers = (...list) => new RegExp(list.map((n) => `\\s+${n}\\r?\\n`).join(''));

/*
 * What running an example under node should give.  An example that is not
 * here is only built: it needs a page (a canvas, the mouse) or a person at the
 * keyboard.  endless: the program does not end, and is stopped after so many
 * milliseconds.  open: its keyboard stays open, with nobody typing.
 */
const RUNS = {
	'hello': { stdout: /^Hello World\r?\n$/ },
	'pipeline': { stdout: squares(10) },
	'two-files': { stdout: /\S/ },
	'commstime': { input: 'y', endless: 5000, stdout: /Last value received = \d+/ },
	'times-table': { stdout: /^ 1 x 7 =   7\n 2 x 7 =  14\n[\s\S]*12 x 7 =  84\n$/ },
	'gcd': { stdout: 'gcd (1071, 462) = 21\n' },
	'squares': { stdout: squares(10) },
	'deadlock': { stdout: /^Two processes, each about to send first\.\.\.\n$/, stderr: /deadlock/, status: 2 },
	'protocols': { stdout: /^reading 1: sensor 1 says [\s\S]*control: the rate is now 10\n[\s\S]*control: count reset\nreading 1: sensor 2 says [\s\S]*control: stop\n$/ },
	'mux': { endless: 3000, stdout: /Press Stop to end\.\n\s+0\n\s+1\n[\s\S]*\s1000\n/ },
	'buffer': { endless: 4000, stdout: /^The producer[^\n]*\nput 1\n(put \d\n)+ +got 1\nput \d\n +got 2\n/ },
	'reset': { open: true, endless: 2000, stdout: numbers(1, 2, 3) },
	'collect': { endless: 3000, stdout: /Press Stop to end\.\n\s+0[\s\d]*\s4\s/ },
	'ticker': { endless: 3000, stdout: /tick 0\ntick 1\ntick 2\n/ },
	'timeout': { open: true, endless: 5000, stdout: /within three seconds\.\.\. timed out\n/ },
	'legoland': { endless: 2500, stdout: numbers(0, 1, 3, 6, 10) },
	'fibonacci': { endless: 2500, stdout: numbers(0, 1, 1, 2, 3, 5, 8) },
	'demo': { endless: 2000, stdout: /^\s+0\s+1\s+0\s+-?\d+\r?\n\s+1\s+4\s+1\s+-?\d+\r?\n\s+2\s+9\s+1\s/ },
	'echoing': { input: 'occam Z', stdout: /^occam Z\r?\n$/ }
};

const load = (name) => fs.readFileSync(path.join(toolchainDir, name));
const cc = yowaspCompiler(clang, { fetchProgress: () => {} });
const toolchain = createToolchain({
	occ21: await WebAssembly.compile(load('occ21.wasm')), tranx86: await WebAssembly.compile(load('tranx86.wasm')),
	sysroot: new Uint8Array(load('sysroot.tar')), cc
});

await cc.prefetch();
let failed = 0;

for (const name of Object.keys(RUNS)) {
	if (!index.some((x) => x.name === name)) {
		console.log(`FAIL  ${name}: an expectation for an example that the index does not have`);
		failed++;
	}
}
for (const example of index.filter((x) => !process.argv[2] || x.name.includes(process.argv[2]))) {
	const started = Date.now();
	const wrong = [], files = {};

	for (const key of ['name', 'title', 'about', 'main', 'files', 'group']) {
		if (!example[key]) {
			wrong.push(`the index gives it no ${key}`);
		}
	}
	for (const file of example.files || []) {
		const p = path.join(dir, example.name, file);

		if (fs.existsSync(p)) {
			files[file] = fs.readFileSync(p, 'utf8');
		} else {
			wrong.push(`${file} is in the index and not on disk`);
		}
	}
	for (const file of fs.existsSync(path.join(dir, example.name)) ? fs.readdirSync(path.join(dir, example.name)) : []) {
		if (!(file in files)) {
			wrong.push(`${file} is on disk and not in the index`);
		}
	}

	const r = await toolchain.build({ files, main: example.main });
	const c = { name: example.name, ...(RUNS[example.name] || {}) };

	if (RUNS[example.name]) {
		wrong.push(...await judge(c, r, 'example'));
	} else if (!r.ok) {
		wrong.push('it did not build: ' + JSON.stringify(r.diagnostics.filter((d) => d.severity === 'error').slice(0, 4)));
	}
	failed += wrong.length ? 1 : 0;
	report({ name: example.name + (RUNS[example.name] ? '' : ' (built only)') }, r, Date.now() - started, wrong);
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
