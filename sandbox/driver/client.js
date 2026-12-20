// The toolchain as a page uses it: it runs in a worker (worker.js).
//
//   const builder = createBuilder({ toolchain: URL, onProgress });
//   await builder.ready;     the tools are there: a build starts at once
//   const result = await builder.build({ files, main, options, onLog });
//
// The URL is resolved against the page.  onProgress is told
// { part, done, total } while the parts are fetched (the two compilers, the
// library and the image of the run-time system: a few megabytes in all).

export function createBuilder({ toolchain, onProgress = () => {} }) {
	const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
	const builds = new Map();
	let nextId = 1, settle;
	const ready = new Promise((resolve, reject) => {
		settle = { resolve, reject };
	});

	/* nobody has to wait for it */
	ready.catch(() => {});

	worker.onmessage = ({ data }) => {
		if (data.type === 'progress') {
			onProgress(data);
		} else if (data.type === 'ready') {
			settle.resolve();
		} else if (data.type === 'failed') {
			settle.reject(new Error(data.message));
		} else if (data.type === 'log') {
			const b = builds.get(data.id);

			if (b && b.onLog) {
				b.onLog(data.text);
			}
		} else if (data.type === 'built') {
			const b = builds.get(data.id);

			builds.delete(data.id);
			b.resolve(data.result);
		}
	};
	worker.onerror = (e) => {
		const error = new Error(`the toolchain's worker failed: ${e.message || 'it could not be loaded'}`);

		settle.reject(error);
		for (const b of builds.values()) {
			b.reject(error);
		}
		builds.clear();
	};
	worker.postMessage({ type: 'init', toolchain: new URL(toolchain, location.href).href });

	return {
		ready,
		async build({ files, main, options = {}, onLog = null }) {
			await ready;
			return new Promise((resolve, reject) => {
				const id = nextId++;

				builds.set(id, { resolve, reject, onLog });
				worker.postMessage({ type: 'build', id, files, main, options });
			});
		},
		/* give up the worker, and any build that is under way */
		close() {
			worker.terminate();
		}
	};
}
