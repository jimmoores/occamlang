// What the sandbox remembers between visits, in the browser's own database
// (IndexedDB).  When that cannot be used (some private windows), it remembers
// for as long as the page is open, and `persistent` says so.

const DB = 'occam-sandbox', STORE = 'state';

export async function openStore() {
	const memory = new Map();
	let db = null;

	try {
		db = await new Promise((resolve, reject) => {
			const request = indexedDB.open(DB, 1);

			request.onupgradeneeded = () => request.result.createObjectStore(STORE);
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
			request.onblocked = () => reject(new Error('blocked'));
		});
	} catch (e) {
		db = null;
	}

	const request = (mode, act) => new Promise((resolve, reject) => {
		const tx = db.transaction(STORE, mode), r = act(tx.objectStore(STORE));

		tx.oncomplete = () => resolve(r.result);
		tx.onerror = tx.onabort = () => reject(tx.error);
	});

	/* ask the browser not to clear this site's data when it tidies up (Safari does after a week without a visit) */
	if (db && navigator.storage && navigator.storage.persist) {
		navigator.storage.persist().catch(() => {});
	}
	return {
		persistent: db !== null,
		async get(key) {
			return db ? request('readonly', (s) => s.get(key)) : memory.get(key);
		},
		async set(key, value) {
			if (db) {
				await request('readwrite', (s) => s.put(value, key));
			} else {
				memory.set(key, value);
			}
		}
	};
}
