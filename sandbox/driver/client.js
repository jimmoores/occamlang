// The toolchain as a page uses it: it runs in a worker (worker.js).
//
//   const builder = createBuilder({ toolchain: URL, clang: URL, onProgress });
//   await builder.ready;     the tools are there: a build can be asked for
//   await builder.warm;      the C compiler is there too: a build starts at once
//   const result = await builder.build({ files, main, options, onLog });
//
// The URLs are resolved against the page.  onProgress is told
// { part, done, total } while the parts are fetched (the C compiler, part
// "clang", is by far the largest; it is fetched in the background as soon as
// the tools are there).

export function createBuilder({ toolchain, clang, onProgress = () => {} }) {
	const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
	const builds = new Map();
	let nextId = 1, settle, settleWarm;
	const ready = new Promise((resolve, reject) => {
		settle = { resolve, reject };
	});
	const warm = new Promise((resolve, reject) => {
		settleWarm = { resolve, reject };
	});

	/* nobody has to wait for it */
	warm.catch(() => {});

	worker.onmessage = ({ data }) => {
		if (data.type === 'progress') {
			onProgress(data);
		} else if (data.type === 'ready') {
			settle.resolve();
		} else if (data.type === 'failed') {
			settle.reject(new Error(data.message));
			settleWarm.reject(new Error(data.message));
		} else if (data.type === 'warm') {
			settleWarm.resolve();
		} else if (data.type === 'cold') {
			settleWarm.reject(new Error(data.message));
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
		settleWarm.reject(error);
		for (const b of builds.values()) {
			b.reject(error);
		}
		builds.clear();
	};
	worker.postMessage({ type: 'init', toolchain: new URL(toolchain, location.href).href, clang: new URL(clang, location.href).href });

	return {
		ready,
		warm,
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
