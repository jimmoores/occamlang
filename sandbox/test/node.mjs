// Build the test programs with the toolchain, all of it WebAssembly, under
// node, and run what comes out.  usage: node test/node.mjs [PATTERN]

import fs from 'node:fs';
import path from 'node:path';
import * as clang from '@yowasp/clang';
import { createToolchain } from '../driver/razor.js';
import { yowaspCompiler } from '../driver/cc-yowasp.js';
import { CASES } from './cases.mjs';
import { judge, project, report, toolchainDir } from './common.mjs';

const load = (name) => fs.readFileSync(path.join(toolchainDir, name));
const cc = yowaspCompiler(clang, { fetchProgress: () => {} });
const toolchain = createToolchain({
	occ21: await WebAssembly.compile(load('occ21.wasm')), tranx86: await WebAssembly.compile(load('tranx86.wasm')),
	sysroot: new Uint8Array(load('sysroot.tar')), cc
});

await cc.prefetch();
let failed = 0;

for (const c of CASES.filter((c) => !process.argv[2] || c.name.includes(process.argv[2]))) {
	const started = Date.now();
	const r = await toolchain.build(project(c));
	const wrong = await judge(c, r);

	failed += wrong.length ? 1 : 0;
	report(c, r, Date.now() - started, wrong);
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
