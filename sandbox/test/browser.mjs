// Build the test programs in a page (the toolchain in its worker), in each
// browser engine, and run what comes out under node.
// usage: node test/browser.mjs [chromium|firefox|webkit]...

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import * as playwright from 'playwright';
import { CASES } from './cases.mjs';
import { here, judge, project, report } from './common.mjs';

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json' };
const rootDir = path.join(here, '..');
const server = http.createServer((req, res) => {
	const file = path.join(rootDir, decodeURIComponent(new URL(req.url, 'http://x').pathname));

	if (!file.startsWith(rootDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
		res.writeHead(404).end('not found');
		return;
	}
	res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'content-length': fs.statSync(file).size });
	fs.createReadStream(file).pipe(res);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

const url = `http://127.0.0.1:${server.address().port}/test/page.html`;
const engines = process.argv.slice(2).length ? process.argv.slice(2) : ['chromium', 'firefox', 'webkit'];
let failed = 0;

for (const name of engines) {
	const browser = await playwright[name].launch();
	const page = await browser.newPage();
	const errors = [];

	page.on('pageerror', (e) => errors.push(e.message));
	page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
	try {
		await page.goto(url);
		await page.waitForFunction('window.toolchainReady || window.toolchainFailed', null, { timeout: 120000 });
		if (await page.evaluate('window.toolchainFailed')) {
			throw new Error('the toolchain did not load: ' + await page.evaluate('window.toolchainFailed'));
		}
		for (const c of CASES) {
			const r = await page.evaluate((p) => window.build(p), project(c));

			r.wasm = r.wasm ? new Uint8Array(Buffer.from(r.wasm, 'base64')) : null;

			const wrong = await judge(c, r, name);

			failed += wrong.length ? 1 : 0;
			report(c, r, r.ms, wrong, name + ' ');
		}
		if (errors.length) {
			failed++;
			console.log(`FAIL  ${name}: the page reported ${JSON.stringify(errors)}`);
		}
	} catch (e) {
		failed++;
		console.log(`FAIL  ${name}: ${e.message}${errors.length ? '; the page reported ' + JSON.stringify(errors) : ''}`);
	}
	await browser.close();
}
server.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
