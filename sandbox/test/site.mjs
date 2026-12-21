// The sandbox page of the built site (../dist), in each browser engine: the
// editor, a run with the terminal, a canvas, compiler errors, more than one
// file, and what is remembered after a reload.
// usage: node test/site.mjs [--shots DIRECTORY] [chromium|firefox|webkit]...

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import * as playwright from 'playwright';
import { here } from './common.mjs';

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.json': 'application/json', '.svg': 'image/svg+xml' };
const dist = path.join(here, '..', '..', 'dist');
const args = process.argv.slice(2);
const shots = args[0] === '--shots' ? args.splice(0, 2)[1] : null;
/* while this is set, the compiler is slow to arrive (milliseconds before the server answers for a part of it) */
let compilerDelay = 0;
/* while this is set, the files of the examples are slow to arrive too */
let exampleDelay = 0;
/* ... and while this is, they are not there at all */
let exampleMissing = false;
const EXAMPLE_FILE = /[\\/]sandbox[\\/]examples[\\/][^\\/]+[\\/][^\\/]+$/;
const server = http.createServer(async (req, res) => {
	const file = path.join(dist, decodeURIComponent(new URL(req.url, 'http://x').pathname));

	if (compilerDelay && file.endsWith('occ21.wasm')) {
		await new Promise((resolve) => setTimeout(resolve, compilerDelay));
	}
	if (exampleDelay && EXAMPLE_FILE.test(file)) {
		await new Promise((resolve) => setTimeout(resolve, exampleDelay));
	}
	if (exampleMissing && EXAMPLE_FILE.test(file)) {
		res.writeHead(404).end('not found');
		return;
	}

	if (!file.startsWith(dist) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
		res.writeHead(404).end('not found');
		return;
	}
	res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'content-length': fs.statSync(file).size });
	fs.createReadStream(file).pipe(res);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

const url = `http://127.0.0.1:${server.address().port}/playground.html`;
let failed = 0;

for (const name of args.length ? args : ['chromium', 'firefox', 'webkit']) {
	const browser = await playwright[name].launch();
	const context = await browser.newContext({ viewport: { width: 1400, height: 860 } });
	const page = await context.newPage();
	const errors = [];
	const step = async (what, act) => {
		try {
			await act();
			console.log(`PASS  ${name}  ${what}`);
		} catch (e) {
			failed++;
			console.log(`FAIL  ${name}  ${what}: ${e.message.split('\n')[0]}`);
			if (shots) {
				await page.screenshot({ path: path.join(shots, `${name}-FAILED-${what.replace(/[^a-z0-9]+/gi, '-').slice(0, 40)}.png`) }).catch(() => {});
			}
		}
	};
	const statusIs = (re, timeout = 120000) => page.waitForFunction((source) => new RegExp(source).test(document.getElementById('sbx-status').textContent), re.source, { timeout });
	const program = () => page.frames().find((f) => f !== page.mainFrame() && f.parentFrame() === page.mainFrame());
	const terminalShows = async (text, timeout = 60000) => {
		const end = Date.now() + timeout;

		for (;;) {
			const f = program();
			const shown = f ? await f.evaluate(() => document.body.innerText).catch(() => '') : '';

			if (shown.includes(text)) {
				return;
			}
			if (Date.now() > end) {
				throw new Error(`the terminal shows ${JSON.stringify(shown.slice(0, 200))}, not ${JSON.stringify(text)}`);
			}
			await page.waitForTimeout(100);
		}
	};
	const example = async (title) => {
		await page.click('#sbx-examples');
		await page.click(`.sbx-example:has(strong:text-is("${title}"))`);
	};
	const shot = async (tag) => shots && page.screenshot({ path: path.join(shots, `${name}-${tag}.png`) });

	page.on('pageerror', (e) => errors.push(e.message));
	page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

	await step('the page loads, and the compiler is ready', async () => {
		await page.goto(url);
		await statusIs(/^Ready/);
	});
	await step('the first visit opens the hello example in the editor, coloured', async () => {
		await page.waitForSelector('.sbx-tab.is-active:has-text("hello/hello.occ")');
		await page.waitForFunction(() => (document.querySelector('#sbx-editor .view-lines')?.textContent || '').includes('PROC'));
		/* occam's keywords are coloured: some token has the colour of keywords, which is not the text's (the colours come a moment after the text) */
		await page.waitForFunction(() => new Set(Array.from(document.querySelectorAll('#sbx-editor .view-line span span'), (s) => getComputedStyle(s).color)).size >= 3,
			null, { timeout: 10000 }).catch(() => {
			throw new Error('the listing has fewer than three colours');
		});
	});
	await step('Run compiles hello and its output is on the terminal', async () => {
		await page.click('#sbx-run');
		await terminalShows('Hello World');
		await statusIs(/ended/);
		await shot('hello');
	});
	await step('a canvas: the bouncing balls draw, and Stop ends them', async () => {
		await example('Bouncing balls');
		await page.click('#sbx-run');
		await statusIs(/Running bounce\.occ/);
		await page.waitForFunction(() => true);

		const end = Date.now() + 30000;

		for (;;) {
			const colours = await program().evaluate(() => {
				const c = document.querySelector('canvas');

				if (!c) {
					return 0;
				}

				const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data, seen = new Set();

				for (let i = 0; i < d.length; i += 4 * 7) {
					seen.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]);
				}
				return seen.size;
			}).catch(() => 0);

			if (colours >= 4) {
				break;
			}
			if (Date.now() > end) {
				throw new Error(`the canvas has ${colours} colours`);
			}
			await page.waitForTimeout(200);
		}
		await shot('bounce');
		await page.click('#sbx-stop');
		await statusIs(/^Stopped/);
		if (program()) {
			throw new Error('the frame of the program is still there');
		}
	});
	await step('more than one file: #USE and #INCLUDE', async () => {
		await example('Two files');
		await page.click('#sbx-run');
		await terminalShows('hello from two files!');
		await statusIs(/ended/);
	});
	await step('the keyboard reaches the program', async () => {
		await example('Commstime');
		await page.click('#sbx-run');
		await terminalShows('Sequential delta?');
		await program().locator('body').click();
		await page.keyboard.press('y');
		await terminalShows('Last value received', 90000);
		await page.click('#sbx-stop');
	});
	await step('the text Mandelbrot fits the terminal, and the terminal fits its pane', async () => {
		await example('Mandelbrot in text');
		await page.click('#sbx-run');
		await statusIs(/Running mandelbrot\.occ/);
		await page.waitForTimeout(2500);

		const seen = await program().evaluate(() => ({
			rows: Array.from(document.querySelectorAll('.razor-term-screen .razor-term-row'), (r) => r.textContent.replace(/\s+$/, '').length),
			overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
			term: document.querySelector('.razor-term').offsetWidth, pane: document.documentElement.clientWidth
		}));

		if (seen.overflow > 0 || seen.term > seen.pane) {
			throw new Error(`the terminal is ${seen.term} px wide in a pane of ${seen.pane} px`);
		}
		/* 24 lines of at most 78 characters (blanks at the end of a line are not counted), most of them full, and nothing on a 25th */
		if (seen.rows.length !== 25 || seen.rows[24] !== 0 || seen.rows.some((n) => n > 78) || seen.rows.filter((n) => n === 78).length < 12) {
			throw new Error(`the lines are ${JSON.stringify(seen.rows)} characters long`);
		}
		await shot('mandelbrot-text');
		await page.click('#sbx-stop');
	});
	await step('the canvas Mandelbrot paints a picture', async () => {
		await example('Mandelbrot on a canvas');
		await page.click('#sbx-run');
		await statusIs(/Running mandelbrot\.occ/);

		const end = Date.now() + 30000;

		for (;;) {
			const colours = await program().evaluate(() => {
				const c = document.querySelector('canvas');

				if (!c) {
					return 0;
				}

				const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data, seen = new Set();

				for (let i = 0; i < d.length; i += 4 * 11) {
					seen.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]);
				}
				return seen.size;
			}).catch(() => 0);

			if (colours >= 20) {
				break;
			}
			if (Date.now() > end) {
				throw new Error(`the canvas has ${colours} colours`);
			}
			await page.waitForTimeout(200);
		}
		await page.waitForTimeout(1500);
		await shot('mandelbrot-canvas');
		await page.click('#sbx-stop');
	});
	await step('the examples are listed in groups', async () => {
		await page.click('#sbx-examples');

		const seen = await page.evaluate(() => ({
			groups: Array.from(document.querySelectorAll('#sbx-dialog h3'), (h) => h.textContent),
			examples: document.querySelectorAll('#sbx-dialog .sbx-example').length
		}));

		await page.click('#sbx-dialog button[type=submit]');
		if (seen.groups.length < 4 || seen.examples < 25) {
			throw new Error(`there are ${seen.examples} examples in the groups ${JSON.stringify(seen.groups)}`);
		}
	});
	await step('a run link of a Learn page opens its program in the playground and runs it', async () => {
		await page.goto(new URL('learn/alt.html', url).href);

		const links = await page.locator('a.run-btn').count();

		if (links !== 6) {
			throw new Error(`the page has ${links} run links, not 6`);
		}
		await shot('learn');
		await page.click('a.run-btn[href*="example=ticker&"]');
		await page.waitForURL(/playground\.html/);
		await page.waitForSelector('.sbx-tab.is-active:has-text("ticker/ticker.occ")');
		await terminalShows('tick 2', 240000);
		if (new URL(page.url()).hash !== '') {
			throw new Error(`the address still asks for the example: ${page.url()}`);
		}
		await page.click('#sbx-stop');
	});
	await step('a link followed while the page is open, and a key for the program it runs', async () => {
		await page.evaluate(() => { location.hash = '#example=timeout&run'; });
		await page.waitForSelector('.sbx-tab.is-active:has-text("timeout/timeout.occ")');
		await terminalShows('within three seconds...');
		await program().locator('body').click();
		await page.keyboard.press('k');
		await terminalShows('got a key');
		await terminalShows('timed out');
		await page.click('#sbx-stop');
	});
	await step('a deadlock is reported on the terminal', async () => {
		await page.evaluate(() => { location.hash = '#example=deadlock&run'; });
		await terminalShows('deadlocked');
		await statusIs(/deadlock\.occ (ended with status 2|failed)/);
		await shot('deadlock');
	});
	await step('a link to an example that does not exist says so', async () => {
		await page.evaluate(() => { location.hash = '#example=nonesuch'; });
		await statusIs(/There is no example called "nonesuch"/, 10000);
	});
	await step('Run pressed while an example is still on its way runs that example, not the one before', async () => {
		/* long enough for the clicks of this test to come before the example on the slowest machine */
		exampleDelay = 3000;
		await example('Greatest common divisor');
		await page.click('#sbx-run');
		await statusIs(/^Opening .Greatest common divisor/, 5000);
		await page.waitForSelector('.sbx-tab.is-active:has-text("gcd/gcd.occ")');
		await terminalShows('gcd (1071, 462) = 21');
		await statusIs(/gcd\.occ ended/);
	});
	exampleDelay = 0;
	await step('of two examples asked for one after the other, the second is the one that opens', async () => {
		exampleDelay = 3000;
		await example('A times table');
		await example('Producer and consumer');
		await page.waitForSelector('.sbx-tab.is-active:has-text("squares/squares.occ")');
		exampleDelay = 0;
		/* the first arrived before the second, and is not wanted any more */
		await page.waitForTimeout(1000);
		if (await page.locator('.sbx-tab:has-text("times-table/table.occ")').count() !== 0) {
			throw new Error('the first was opened as well');
		}
		if (await page.locator('.sbx-tab.is-active:has-text("squares/squares.occ")').count() !== 1) {
			throw new Error('the second is not on show any more');
		}
		if (/^Opening/.test(await page.textContent('#sbx-status'))) {
			throw new Error('the status still says that something is being opened');
		}
	});
	exampleDelay = 0;
	await step('an example that cannot be fetched says so, and Run does not start what was there before', async () => {
		const reported = errors.length;

		exampleDelay = 3000;
		exampleMissing = true;
		await example('Protocols');
		await page.click('#sbx-run');
		await statusIs(/Could not load the example/, 10000);
		await page.waitForTimeout(1500);
		if (!/Could not load the example/.test(await page.textContent('#sbx-status'))) {
			throw new Error('something was run: ' + await page.textContent('#sbx-status'));
		}
		if (await page.locator('.sbx-tab.is-active:has-text("squares/squares.occ")').count() !== 1) {
			throw new Error('the file on show is not the one that was there before');
		}
		/* the browser's own complaint about the missing file is expected here */
		errors.length = reported;
	});
	exampleDelay = 0;
	exampleMissing = false;
	await step('a mistake is marked in the editor and listed', async () => {
		await example('Hello world');
		await page.click('#sbx-editor .view-lines');
		await page.keyboard.press('ControlOrMeta+End');
		await page.keyboard.type('\nPROC broken ()\n  x := 1\n:\n');
		await page.click('#sbx-run');
		await statusIs(/did not compile/);
		await page.waitForSelector('#sbx-build:not([hidden]) .sbx-diag.is-error');
		await page.waitForSelector('#sbx-editor .squiggly-error');
		await shot('error');
	});
	await step('the files are still there after a reload', async () => {
		await page.waitForTimeout(700);
		await page.reload();
		await statusIs(/^Ready/);
		await page.waitForFunction(() => (document.querySelector('#sbx-editor .view-lines')?.textContent || '').includes('broken'));
		if (await page.locator('.sbx-project').count() < 4) {
			throw new Error('fewer than four projects');
		}
	});
	await step('Run before the compiler has arrived: a progress box, then the program', async () => {
		const fresh = await browser.newContext({ viewport: { width: 1400, height: 860 } });
		const early = await fresh.newPage();

		/* the compiler takes its time */
		compilerDelay = 4000;
		await early.goto(url);
		await early.waitForSelector('.sbx-tab.is-active:has-text("hello/hello.occ")');
		await early.waitForSelector('#sbx-progress:not([hidden])');
		await early.waitForSelector('#sbx-run:not([disabled])');
		await early.click('#sbx-run');
		await early.waitForSelector('#sbx-dialog[open] progress');
		if (shots) {
			await early.screenshot({ path: path.join(shots, `${name}-waiting.png`) });
		}
		await early.waitForSelector('#sbx-dialog:not([open])', { state: 'attached', timeout: 60000 });
		compilerDelay = 0;

		const end = Date.now() + 60000;

		for (;;) {
			const f = early.frames().find((x) => x.parentFrame() === early.mainFrame());

			if (f && (await f.evaluate(() => document.body.innerText).catch(() => '')).includes('Hello World')) {
				break;
			}
			if (Date.now() > end) {
				throw new Error('the program did not run after the wait: ' + await early.textContent('#sbx-status'));
			}
			await early.waitForTimeout(100);
		}
		if (!await early.isHidden('#sbx-progress')) {
			throw new Error('the progress strip is still shown');
		}
		await fresh.close();
	});
	compilerDelay = 0;
	await step('the page reported no errors', async () => {
		if (errors.length) {
			throw new Error(JSON.stringify(errors.slice(0, 5)));
		}
	});
	await browser.close();
}
server.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
