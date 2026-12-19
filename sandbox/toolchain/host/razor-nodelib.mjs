/*
 *	razor-nodelib.mjs -- what the node programs of the Razor WebAssembly
 *	host share: finding plug-ins, and loading them
 *	Copyright (C) 2026 The Razor developers
 *
 *	Used by razor-node.mjs (run a program), razor-pack.mjs (make a page
 *	of it) and razor-serve.mjs (serve the development page), so that a
 *	program gets the same plug-ins whichever way it is run.
 *
 *	This program is free software; you can redistribute it and/or modify
 *	it under the terms of the GNU General Public License as published by
 *	the Free Software Foundation; either version 2 of the License, or
 *	(at your option) any later version.
 *
 *	This program is distributed in the hope that it will be useful,
 *	but WITHOUT ANY WARRANTY; without even the implied warranty of
 *	MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 *	GNU General Public License for more details.
 *
 *	You should have received a copy of the GNU General Public License
 *	along with this program; if not, write to the Free Software
 *	Foundation, Inc., 675 Mass Ave, Cambridge, MA 02139, USA.
 */

import fs from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/* the directory of the host's files */
export const HOST_DIR = path.dirname(fileURLToPath(import.meta.url));

//{{{  export function needsPlugins(module)
/*
 *	Does MODULE (a WebAssembly.Module) import anything that only a
 *	plug-in can provide?  razor.host_caps is the host's own.
 */
export function needsPlugins(module) {
	return WebAssembly.Module.imports(module).some((imp) => imp.module === 'razor' && imp.name !== 'host_caps');
}
//}}}
//{{{  export function pluginFiles(named)
/*
 *	The plug-in files, in order of precedence (where two plug-ins
 *	provide the same function the earlier one wins): the files in NAMED
 *	(--plugin options), those in the environment variable
 *	RAZOR_WASM_PLUGINS (separated like the directories of PATH), then
 *	the files razor-plugin-*.js next to this one in alphabetical order.
 *	Returns [{ name, file }...]: the name as it was given and the real
 *	path; a file that is named twice counts once.  Throws an Error when
 *	a file does not exist.
 */
export function pluginFiles(named = []) {
	const names = [...named];
	const seen = new Set(), files = [];

	for (const f of (process.env.RAZOR_WASM_PLUGINS || '').split(path.delimiter)) {
		if (f !== '') {
			names.push(f);
		}
	}
	for (const f of fs.readdirSync(HOST_DIR).sort()) {
		if (/^razor-plugin-.*\.js$/.test(f)) {
			names.push(path.join(HOST_DIR, f));
		}
	}
	for (const name of names) {
		let file;

		try {
			file = fs.realpathSync(path.resolve(name));
		} catch (e) {
			throw new Error(`plug-in ${name}: ${e.code === 'ENOENT' ? 'no such file' : e.message}`);
		}
		if (!seen.has(file)) {
			seen.add(file);
			files.push({ name, file });
		}
	}
	return files;
}
//}}}
//{{{  export async function importPlugin(file)
/*
 *	The default export of the plug-in FILE.  A plug-in is an ES module
 *	whatever its name is and whatever package.json lies above it: node
 *	would take a .js file under a package.json with "type": "commonjs"
 *	for CommonJS (and fail on its export), and under one without a type
 *	it would guess, and say so on standard error, which is the
 *	program's.  So a hook of node's loader (module.registerHooks), one
 *	for each file, gives node the text of the file as a module when the
 *	file's own address is imported, the way a browser takes a script
 *	whatever lies next to it.  import.meta.url is then that file: URL,
 *	and stack traces and errors name the file.
 *
 *	A node without registerHooks (it came with node 22.15 and 23.5)
 *	imports the text from a data: address instead, and import.meta.url
 *	is that address, against which no relative name can be resolved.
 *	The line at the end gives stack traces the name of the file, and
 *	errors that quote the address get the name of the file instead.
 */
const hooked = new Set();		/* the addresses that a hook answers for */

export async function importPlugin(file) {
	if (typeof Module.registerHooks === 'function') {
		/* the address as node's own resolution makes it, through symbolic links */
		const real = fs.realpathSync(file), url = pathToFileURL(real).href;

		if (!hooked.has(url)) {
			hooked.add(url);
			Module.registerHooks({
				load(address, context, nextLoad) {
					if (address !== url) {
						return nextLoad(address, context);
					}
					return { format: 'module', source: fs.readFileSync(real, 'utf8'), shortCircuit: true };
				}
			});
		}
		return (await import(url)).default;
	}

	const text = fs.readFileSync(file, 'utf8') + `\n//# sourceURL=${pathToFileURL(file).href}\n`;
	const address = 'data:text/javascript;base64,' + Buffer.from(text).toString('base64');

	try {
		return (await import(address)).default;
	} catch (e) {
		if (e instanceof Error && e.message.includes(address)) {
			e.message = e.message.split(address).join(file);
		}
		throw e;
	}
}
//}}}
