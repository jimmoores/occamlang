// Running a compiled program: in a frame of its own that can touch nothing of
// the page around it (no storage, no cookies, not this document), with
// Razor's own host (terminal, stage, the plug-in of the web library) written
// into the frame, the way razor-pack.mjs writes it into a page.

const HOST_FILES = ['razor-rt.js', 'razor-term.js', 'razor-web.js', 'razor-plugin-web.js'];

/* HOST: the URL of the directory of Razor's host files */
export async function createRunner(host) {
	const texts = await Promise.all(HOST_FILES.map(async (name) => {
		const response = await fetch(new URL(name, host));

		if (!response.ok) {
			throw new Error(`${name}: ${response.status}`);
		}
		return response.text();
	}));
	/* each file has one export, as its last line; here it is what an expression gives */
	const parts = texts.map((text, i) => {
		const m = text.replace(/\s+$/, '').match(/^([\s\S]*)\nexport default (\w+);$/);

		if (!m) {
			throw new Error(`${HOST_FILES[i]}: the last line is not "export default NAME;"`);
		}
		return `const part${i} = await (async () => {\n${m[1]}\nreturn ${m[2]};\n})();`;
	});
	const script = parts.join('\n') + `
const control = { current: null };
const tell = (message) => parent.postMessage({ razorSandbox: true, ...message }, '*');
new MutationObserver(() => {
	const d = document.documentElement.dataset;

	tell({ type: 'state', state: d.razorState, status: d.razorStatus === undefined ? null : Number(d.razorStatus) });
}).observe(document.documentElement, { attributes: true, attributeFilter: ['data-razor-state', 'data-razor-status'] });
addEventListener('message', (e) => {
	if (e.source !== parent || !e.data) {
		return;
	}
	if (e.data.type === 'run' && control.current === null) {
		control.current = part2.start({ runtime: part0, Terminal: part1, root: document.getElementById('razor'), wasm: e.data.wasm,
			name: e.data.name, plugins: [part3], marker: document.documentElement, cols: e.data.cols, rows: e.data.rows });
	} else if (e.data.type === 'stop' && control.current) {
		control.current.stop();
	}
});
/* the terminal is 80 columns wide, as programs expect: its type is made smaller, down to a limit, when the frame is narrower than that */
const fit = () => {
	const term = document.querySelector('.razor-term');

	if (term) {
		const size = parseFloat(getComputedStyle(term).getPropertyValue('--razor-term-font-size')) || 14;
		const scale = Math.min(1, (document.documentElement.clientWidth - 24) / (term.offsetWidth * 14 / size));
		const next = Math.max(9, Math.floor(14 * scale * 2) / 2);

		if (next !== size) {
			term.style.setProperty('--razor-term-font-size', next + 'px');
			term.style.setProperty('--razor-term-line', Math.round(next * 18 / 14) + 'px');
		}
	}
};
new ResizeObserver(fit).observe(document.documentElement);
new MutationObserver(fit).observe(document.getElementById('razor'), { childList: true, subtree: true });
tell({ type: 'ready' });
`.replace(/<\/script/gi, '<\\/script');
	const page = (style) => `<!doctype html><html><head><meta charset="utf-8"><style>
html, body { margin: 0; }
body { padding: 12px; font: 14px/1.5 system-ui, sans-serif; ${style} }
/* the page around the frame has the name, the state and the Stop button */
.razor-bar { display: none !important; }
.razor-stage:not(:empty) { margin-bottom: 12px; }
.razor-stage canvas { max-width: 100%; }
</style></head><body><main id="razor"></main><script type="module">${script}</script></body></html>`;

	/*
	 * Run WASM (bytes) in a new frame inside ELEMENT.  onState is told
	 * "loading", "running", "exited" or "failed", and the exit status.
	 * Gives { stop (), remove () }: stop asks the program to end, as its
	 * interrupt key does; remove takes the frame away, whatever the
	 * program is doing.
	 */
	function run(element, wasm, { name = 'program', style = '', onState = () => {} } = {}) {
		const frame = document.createElement('iframe');
		const listener = (e) => {
			if (e.source !== frame.contentWindow || !e.data || !e.data.razorSandbox) {
				return;
			}
			if (e.data.type === 'ready') {
				frame.contentWindow.postMessage({ type: 'run', wasm, name }, '*');
				frame.focus();
			} else if (e.data.type === 'state') {
				onState(e.data.state, e.data.status);
			}
		};

		frame.setAttribute('sandbox', 'allow-scripts');
		frame.setAttribute('title', 'The running program');
		frame.className = 'sbx-frame';
		frame.srcdoc = page(style);
		addEventListener('message', listener);
		element.replaceChildren(frame);
		return {
			frame,
			stop() {
				if (frame.contentWindow) {
					frame.contentWindow.postMessage({ type: 'stop' }, '*');
				}
			},
			remove() {
				removeEventListener('message', listener);
				frame.remove();
			}
		};
	}

	return { run };
}
