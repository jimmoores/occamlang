// Build the test programs with the toolchain, all of it WebAssembly, under
// node, and run what comes out.  usage: node test/node.mjs [PATTERN]

import { CASES } from './cases.mjs';
import { judge, loadToolchain, project, report } from './common.mjs';

const toolchain = await loadToolchain();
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
