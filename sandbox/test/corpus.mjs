// Build (not run) every program of some directories of a Razor source tree,
// each as a project of one file with the other files of its directory beside
// it.  usage: node test/corpus.mjs DIRECTORY...

import fs from 'node:fs';
import path from 'node:path';
import { loadToolchain } from './common.mjs';

const toolchain = await loadToolchain();
let built = 0, failed = 0;

for (const dir of process.argv.slice(2)) {
	const files = {};

	for (const name of fs.readdirSync(dir)) {
		if (/\.(occ|inc)$/.test(name)) {
			files[name] = fs.readFileSync(path.join(dir, name), 'latin1');
		}
	}
	for (const main of Object.keys(files).filter((n) => n.endsWith('.occ'))) {
		const started = Date.now();
		const r = await toolchain.build({ files, main });
		const errors = r.diagnostics.filter((d) => d.severity === 'error');

		r.ok ? built++ : failed++;
		console.log(`${r.ok ? 'built ' : 'FAILED'}  ${path.join(path.basename(dir), main)}  ${Date.now() - started} ms${r.ok ? `  ${r.wasm.length} bytes  [${r.libraries}]` : '  ' + errors.slice(0, 2).map((d) => `${d.file}(${d.line}) ${d.message}`).join(' | ').slice(0, 260)}`);
	}
}
console.log(`${built} built, ${failed} failed`);
