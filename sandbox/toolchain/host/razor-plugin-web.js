/*
 *	razor-plugin-web.js -- Razor WebAssembly host: the page for occam
 *	programs
 *	Copyright (C) 2026 The Razor developers
 *
 *	The JavaScript half of the occam libraries dom, canvas, webterm and
 *	webraster (stdlib/web/libsrc): the functions web_* of the "razor"
 *	import module.  The libraries are thin: what is here decides how a
 *	handle, an event or a pixel looks to a program, and docs/wasm-web.md
 *	describes it.
 *
 *	The functions exist in a page only.  Elsewhere (node) the plug-in
 *	provides nothing, razor.host_caps says so to a program that asks,
 *	and a program that calls one of them all the same is ended by the
 *	runtime with its message for a function that the host does not have.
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

const RazorWebPlugin = (rt) => {
	const page = rt.host.kind === 'browser' ? rt.host : null;

	if (!page) {
		return { name: 'web', caps: 0, imports: {} };
	}

	const doc = page.document, view = page.window;

	//{{{  constants (dom.inc has the same)
	/* event types */
	const ET = {
		SHUTDOWN: 1 << 1, QUIT: 1 << 2, KEYDOWN: 1 << 3, KEYUP: 1 << 4, MOUSEBUTTONDOWN: 1 << 5, MOUSEBUTTONUP: 1 << 6,
		MOUSEMOTION: 1 << 7, WHEEL: 1 << 9, RESIZE: 1 << 10, ENTER: 1 << 11, LEAVE: 1 << 12, FOCUS: 1 << 13, BLUR: 1 << 14,
		CHANGE: 1 << 15, INPUT: 1 << 16, CLICK: 1 << 17, OVERFLOW: 1 << 18, NAMED: 1 << 30
	};
	/* the events that a mask can ask for, and what the browser calls them */
	const STANDARD = [
		[ET.KEYDOWN, 'keydown'], [ET.KEYUP, 'keyup'], [ET.MOUSEBUTTONDOWN, 'mousedown'], [ET.MOUSEBUTTONUP, 'mouseup'],
		[ET.MOUSEMOTION, 'mousemove'], [ET.WHEEL, 'wheel'], [ET.RESIZE, 'resize'], [ET.ENTER, 'mouseenter'],
		[ET.LEAVE, 'mouseleave'], [ET.FOCUS, 'focus'], [ET.BLUR, 'blur'], [ET.CHANGE, 'change'], [ET.INPUT, 'input'],
		[ET.CLICK, 'click']
	];
	/* subscription flags */
	const EF = {
		PREVENT_DEFAULT: 0x01, STOP_PROPAGATION: 0x02, CAPTURE: 0x04, PLAIN_KEYS: 0x08, KEY_FILTER: 0x10, NO_REPEAT: 0x20,
		SDL: 0x40, DISCARD: 0x80, GRAB: 0x100
	};
	/* the fields of an event record, ten words */
	const F = { TYPE: 0, TARGET: 1, ID: 2, MOD: 3, X: 4, Y: 5, DX: 6, DY: 7, BUTTONS: 8, TIME: 9, COUNT: 10 };
	/* events that a queue holds before it drops them */
	const QUEUE_ROOM = 256;
	/* bytes typed into a terminal that nobody has read yet */
	const INPUT_ROOM = 4096;

	/* keys without a character, as the dom module numbers them: KeyboardEvent.key to DOM.KEY */
	const KEY_NAMED = 0x110000;
	const DOM_KEYS = {
		Backspace: 8, Tab: 9, Enter: 13, Escape: 27, Delete: 127,
		ArrowUp: KEY_NAMED + 0x01, ArrowDown: KEY_NAMED + 0x02, ArrowLeft: KEY_NAMED + 0x03, ArrowRight: KEY_NAMED + 0x04,
		Home: KEY_NAMED + 0x05, End: KEY_NAMED + 0x06, PageUp: KEY_NAMED + 0x07, PageDown: KEY_NAMED + 0x08,
		Insert: KEY_NAMED + 0x09, Shift: KEY_NAMED + 0x10, Control: KEY_NAMED + 0x11, Alt: KEY_NAMED + 0x12,
		Meta: KEY_NAMED + 0x13, CapsLock: KEY_NAMED + 0x14, NumLock: KEY_NAMED + 0x15, ScrollLock: KEY_NAMED + 0x16,
		AltGraph: KEY_NAMED + 0x17, ContextMenu: KEY_NAMED + 0x18, Pause: KEY_NAMED + 0x19, PrintScreen: KEY_NAMED + 0x1a
	};
	const DOM_KEY_F0 = KEY_NAMED + 0x100;

	/*
	 * Keys as SDL 1.2 numbers them (RASTER.KEY in the raster module):
	 * KeyboardEvent.code, the place of the key, to the symbol that an
	 * American keyboard has there without Shift.
	 */
	const SDL_KEYS = {
		Backspace: 8, Tab: 9, Enter: 13, Pause: 19, Escape: 27, Space: 32, Quote: 39, Comma: 44, Minus: 45, Period: 46,
		Slash: 47, Semicolon: 59, Equal: 61, BracketLeft: 91, Backslash: 92, BracketRight: 93, Backquote: 96, Delete: 127,
		NumpadDecimal: 266, NumpadDivide: 267, NumpadMultiply: 268, NumpadSubtract: 269, NumpadAdd: 270, NumpadEnter: 271,
		NumpadEqual: 272, ArrowUp: 273, ArrowDown: 274, ArrowRight: 275, ArrowLeft: 276, Insert: 277, Home: 278, End: 279,
		PageUp: 280, PageDown: 281, NumLock: 300, CapsLock: 301, ScrollLock: 302, ShiftRight: 303, ShiftLeft: 304,
		ControlRight: 305, ControlLeft: 306, AltRight: 307, AltLeft: 308, MetaRight: 309, MetaLeft: 310, OSRight: 309,
		OSLeft: 310, Help: 315, PrintScreen: 316, ContextMenu: 319
	};
	/* the modifier keys and their SDL bits (RASTER.MOD): left and right apart */
	const SDL_MODS = {
		ShiftLeft: 0x1, ShiftRight: 0x2, ControlLeft: 0x40, ControlRight: 0x80, AltLeft: 0x100, AltRight: 0x200,
		MetaLeft: 0x400, MetaRight: 0x800, OSLeft: 0x400, OSRight: 0x800
	};
	const SDL_MOD_NUM = 0x1000, SDL_MOD_CAPS = 0x2000, SDL_MOD_MODE = 0x4000;

	const STYLE_ID = 'razor-plugin-web-style';
	const STYLE = `
.razor-terminal:empty { display: none; }
.razor-web-box { display: inline-flex; flex-direction: column; align-items: stretch; gap: 4px; max-width: 100%; }
.razor-web-caption { display: flex; align-items: center; gap: 8px; font: 12px/1.5 system-ui, sans-serif; }
.razor-web-title { flex: 1; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.razor-web-title:empty { display: none; }
.razor-web-close { font: inherit; line-height: 1.2; padding: 0 6px; }
.razor-web-canvas { display: block; image-rendering: pixelated; outline: none; }
.razor-web-canvas:focus-visible { box-shadow: 0 0 0 2px #5b8def; }
`;
	//}}}
	//{{{  failures
	/*
	 * An operation that cannot be carried out does nothing, gives the
	 * neutral result and is counted; the program can ask for the count
	 * and for the last description, and the first few are shown in the
	 * console for whoever develops the program.
	 */
	let errorCount = 0, errorText = '';

	const fault = (text) => {
		errorCount = (errorCount + 1) | 0;
		errorText = text;
		if (errorCount <= 20) {
			view.console.warn('razor web: ' + text);
		}
	};
	//}}}
	//{{{  handles
	/*
	 * A handle is an index into the table (the low 16 bits) and the
	 * generation of that entry (the bits above).  Releasing a handle
	 * moves the entry on to its next generation, so the old handle is
	 * recognised as stale for as long as the entry has not been through
	 * all 32768 of them.  Anything but null and undefined can have a
	 * handle; the first entries are fixed (DOM.WINDOW and the others).
	 */
	const INDEX_BITS = 16, INDEX_MASK = 0xffff, GENERATIONS = 0x8000;
	const table = [null, { value: view, gen: 0 }, { value: doc, gen: 0 }, { value: doc.body, gen: 0 }, { value: page.stage, gen: 0 }];
	const FIXED = table.length;
	const freeEntries = [];

	const entryOf = (handle) => {
		const e = handle > 0 ? table[handle & INDEX_MASK] : null;

		return e && e.value !== undefined && e.gen === (handle >>> INDEX_BITS) ? e : null;
	};
	/* the value of a handle; undefined (and a failure counted) for one that cannot be used */
	const valueOf = (handle, what) => {
		const e = entryOf(handle);

		if (e === null) {
			fault(`${what}: ${handle === 0 ? 'no node (DOM.NULL)' : `handle ${handle} is not valid (released?)`}`);
			return undefined;
		}
		return e.value;
	};
	/* a new handle for VALUE; 0 for nothing */
	const handleFor = (value) => {
		let index;

		if (value === undefined || value === null) {
			return 0;
		}
		if (freeEntries.length > 0) {
			index = freeEntries.shift();
			table[index].value = value;
		} else if (table.length > INDEX_MASK) {
			fault('too many handles: release those that are no longer needed');
			return 0;
		} else {
			index = table.length;
			table.push({ value, gen: 0 });
		}
		return (table[index].gen << INDEX_BITS) | index;
	};
	//}}}
	//{{{  text
	/* text that a function has produced, until web_take_string fetches it */
	let pending = '';

	const keep = (value) => {
		pending = value === undefined || value === null ? '' : String(value);
		return rt.stringLength(pending);
	};
	//}}}
	//{{{  properties and methods
	/*
	 * A name may be a path, "style.color": [the value that has the last
	 * name, the last name].  The empty name is the value itself.
	 */
	const resolve = (object, path) => {
		const names = path.split('.');
		let holder = object;

		for (let i = 0; i < names.length - 1; i++) {
			holder = holder[names[i]];
			if (holder === undefined || holder === null) {
				throw new Error(`${path}: there is no ${names.slice(0, i + 1).join('.')}`);
			}
		}
		return [holder, names[names.length - 1]];
	};
	const getProperty = (handle, ptr, len, what) => {
		const object = valueOf(handle, what), path = rt.getString(ptr, len);

		if (object === undefined || path === '') {
			return object;
		}

		const [holder, name] = resolve(object, path);

		return holder[name];
	};
	const setProperty = (handle, ptr, len, value, what) => {
		const object = valueOf(handle, what);

		if (object !== undefined) {
			const [holder, name] = resolve(object, rt.getString(ptr, len));

			holder[name] = value;
		}
	};
	const callMethod = (handle, ptr, len, args, what) => {
		const object = valueOf(handle, what);

		if (object === undefined) {
			return undefined;
		}

		const path = rt.getString(ptr, len);
		const [holder, name] = resolve(object, path);

		if (typeof holder[name] !== 'function') {
			throw new Error(`${path} is not a method`);
		}
		return holder[name](...args);
	};
	/* a number as an INT: towards zero, and the nearest end of the range for what does not fit */
	const toInt = (value) => {
		const n = Math.trunc(Number(value));

		return Number.isNaN(n) ? 0 : Math.max(-0x80000000, Math.min(0x7fffffff, n));
	};
	const toReal = (value) => {
		const n = Number(value);

		return Number.isNaN(n) ? 0 : n;
	};
	//}}}
	//{{{  keys
	/* the key of a keyboard event for the dom module: the character, or DOM.KEY */
	const domKey = (e) => {
		const key = e.key || '';

		if (DOM_KEYS[key] !== undefined) {
			return DOM_KEYS[key];
		}
		if (/^F[0-9]+$/.test(key)) {
			return DOM_KEY_F0 + Number(key.slice(1));
		}
		/* one character (which may be two UTF-16 units) */
		return key !== '' && key.length === String.fromCodePoint(key.codePointAt(0)).length ? key.codePointAt(0) : KEY_NAMED;
	};
	const domMods = (e) =>
		(e.shiftKey ? 0x1 : 0) | (e.ctrlKey ? 0x2 : 0) | (e.altKey ? 0x4 : 0) | (e.metaKey ? 0x8 : 0) | (e.repeat ? 0x10 : 0);

	/*
	 * The key as SDL 1.2 would report it: the symbol of the key without
	 * Shift.  For a letter that is what the keyboard layout says; for
	 * the rest the place of the key decides, read as on an American
	 * keyboard (the event does not tell what the key gives unshifted).
	 */
	const sdlKey = (e) => {
		const code = e.code || '', key = e.key || '';
		const lower = key.length === 1 ? key.toLowerCase().charCodeAt(0) : 0;

		if (lower >= 97 && lower <= 122) {
			return lower;
		}
		if (SDL_KEYS[code] !== undefined) {
			return SDL_KEYS[code];
		}
		if (/^Key[A-Z]$/.test(code)) {
			return code.charCodeAt(3) + 32;
		}
		if (/^Digit[0-9]$/.test(code)) {
			return code.charCodeAt(5);
		}
		if (/^Numpad[0-9]$/.test(code)) {
			return 256 + code.charCodeAt(6) - 48;
		}
		if (/^F[0-9]+$/.test(code) && Number(code.slice(1)) <= 15) {
			return 281 + Number(code.slice(1));
		}
		/* a key that this table does not know: its character if SDL has a number for it (ASCII, Latin-1) */
		return (lower >= 32 && lower < 127) || (lower >= 160 && lower <= 255) ? lower : 0;
	};
	/*
	 * SDL's modifier state has the left and the right key of each kind;
	 * an event only says whether one of them is down.  So the keys are
	 * followed as they go down and up, and every event corrects what
	 * was missed while the page did not have the keyboard.  The event
	 * of a modifier key itself does not have that key in its state, in
	 * SDL 1.2: pressed, it has the state before; released, the one after.
	 */
	let sdlHeld = 0;
	const sdlMods = (e) => {
		const correct = (down, left, right) => {
			if (!down) {
				sdlHeld &= ~(left | right);
			} else if (!(sdlHeld & (left | right))) {
				sdlHeld |= left;
			}
		};
		let mods, own = 0;

		if (e.type === 'keydown' || e.type === 'keyup') {
			own = SDL_MODS[e.code] || 0;
			sdlHeld = e.type === 'keydown' ? sdlHeld | own : sdlHeld & ~own;
		}
		correct(e.shiftKey, 0x1, 0x2);
		correct(e.ctrlKey, 0x40, 0x80);
		correct(e.altKey, 0x100, 0x200);
		correct(e.metaKey, 0x400, 0x800);
		mods = sdlHeld & ~own;
		if (typeof e.getModifierState === 'function') {
			mods |= (e.getModifierState('NumLock') ? SDL_MOD_NUM : 0) | (e.getModifierState('CapsLock') ? SDL_MOD_CAPS : 0) |
				(e.getModifierState('AltGraph') ? SDL_MOD_MODE : 0);
		}
		return mods;
	};
	//}}}
	//{{{  event queues
	/*
	 * The program's processes take events out of queues; a queue has a
	 * number that is never used again, so that a process which still
	 * asks a queue that is gone gets the shutdown event, not the events
	 * of another one.
	 */
	const queues = new Map();
	let nextQueue = 1;

	const now = () => Math.round(view.performance.now()) | 0;
	/*
	 * The time of an event is never before that of the one recorded
	 * before it.  The times that browsers give events do go back: Firefox
	 * gives mouseenter and mouseover the time at which it makes them, and
	 * the mousemove that follows the earlier time of the input.
	 */
	let lastTime = 0;
	const record = (type, target, time) => {
		const ev = new Array(F.COUNT).fill(0);

		if (time < lastTime) {
			time = lastTime;
		}
		lastTime = time;
		ev[F.TYPE] = type;
		ev[F.TARGET] = target;
		ev[F.TIME] = time;
		return ev;
	};
	/* put an event into a queue and tell the program */
	const post = (queue, ev) => {
		const list = queue.events, last = list[list.length - 1];

		if (queue.closed || rt.dead) {
			return;
		}
		if (ev[F.TYPE] === ET.MOUSEMOTION && last !== undefined && last[F.TYPE] === ET.MOUSEMOTION && last[F.TARGET] === ev[F.TARGET] && queue.lost === 0) {
			/* the pointer has moved on before the program looked: one movement */
			ev[F.DX] += last[F.DX];
			ev[F.DY] += last[F.DY];
			list[list.length - 1] = ev;
		} else if (list.length >= QUEUE_ROOM || queue.lost > 0) {
			/* nothing overtakes what was dropped: the count is reported when the queue has been emptied */
			queue.lost++;
		} else {
			list.push(ev);
		}
		rt.event(rt.EV.DOM);
	};
	/* a length that a computed style gives ("12.5px") in pixels; 0 where there is none */
	const px = (value) => Number.parseFloat(value) || 0;
	/*
	 * The box that a canvas shows its bitmap in, inside its border and
	 * its padding, as the page lays it out: [left, top, width, height,
	 * outer width, outer height], how far in from the outside of the
	 * border it begins, how large it is, and how large with the border
	 * and the padding, in pixels of the page.  These are the exact sizes
	 * of the style that the browser has worked out, where clientWidth and
	 * the like are rounded, and a transformation or a zoom that draws the
	 * canvas larger or smaller does not change them.  All 0 while the
	 * canvas is not shown.
	 */
	const layoutOf = (canvas) => {
		if (canvas.getClientRects().length === 0) {
			return [0, 0, 0, 0, 0, 0];
		}

		const style = view.getComputedStyle(canvas), outer = style.boxSizing === 'border-box';
		const left = px(style.borderLeftWidth) + px(style.paddingLeft), right = px(style.paddingRight) + px(style.borderRightWidth);
		const top = px(style.borderTopWidth) + px(style.paddingTop), bottom = px(style.paddingBottom) + px(style.borderBottomWidth);
		/* the width and the height of the style are those of the border box where the style says so */
		const width = Math.max(0, px(style.width) - (outer ? left + right : 0)), height = Math.max(0, px(style.height) - (outer ? top + bottom : 0));

		return [left, top, width, height, left + width + right, top + height + bottom];
	};
	/*
	 * Show a canvas at WIDTH by HEIGHT pixels of the page, at least one:
	 * the size of the box that the bitmap is shown in, which a border and
	 * a padding come round.  The canvas's own style says so, which comes
	 * before the style sheets of the page (but for a rule marked
	 * !important), also while the canvas is not in the page yet.
	 */
	const showAt = (canvas, width, height) => {
		canvas.style.boxSizing = 'content-box';
		canvas.style.width = Math.max(1, width) + 'px';
		canvas.style.height = Math.max(1, height) + 'px';
	};
	/*
	 * Where a mouse event is, in the pixels of the thing listened on.
	 * The browser gives the place in whole pixels of the page, and an
	 * element need not begin at one: the middle of the pixel that the
	 * pointer is in decides which pixel of the element that is.
	 */
	const place = (e, object) => {
		let x = e.clientX + (Number.isInteger(e.clientX) ? 0.5 : 0), y = e.clientY + (Number.isInteger(e.clientY) ? 0.5 : 0), sx = 1, sy = 1;

		if (object instanceof view.HTMLCanvasElement) {
			/*
			 * A canvas shows its bitmap inside its border and its padding,
			 * and can show it at another size than it has.  The page can draw
			 * the whole canvas larger or smaller again (a transformation that
			 * scales it, a zoom): the box that the browser gives for the
			 * screen is that much larger or smaller than the layout, and a
			 * place on the screen is taken back into the layout by as much.
			 */
			const box = object.getBoundingClientRect(), [left, top, width, height, outerWidth, outerHeight] = layoutOf(object);
			const zx = outerWidth > 0 && box.width > 0 ? box.width / outerWidth : 1, zy = outerHeight > 0 && box.height > 0 ? box.height / outerHeight : 1;

			x = (x - box.left) / zx - left;
			y = (y - box.top) / zy - top;
			if (width > 0 && height > 0) {
				sx = object.width / width;
				sy = object.height / height;
			}
			/* a movement on the screen is taken back into the layout as well */
			return [Math.floor(x * sx), Math.floor(y * sy), sx / zx, sy / zy];
		}
		if (typeof object.getBoundingClientRect === 'function') {
			const box = object.getBoundingClientRect();

			x -= box.left + object.clientLeft;
			y -= box.top + object.clientTop;
		}
		return [Math.floor(x), Math.floor(y), sx, sy];
	};
	/* a wheel amount in pixels, whatever unit the browser reports */
	const wheel = (delta, mode) => {
		const pixels = delta * (mode === 1 ? 16 : mode === 2 ? 400 : 1);

		return pixels > 0 ? Math.max(1, Math.round(pixels)) : pixels < 0 ? Math.min(-1, Math.round(pixels)) : 0;
	};
	/*
	 * Listen for the event NAME on OBJECT and put it into QUEUE as an
	 * event of TYPE.  What must be done to the event itself is done
	 * here, while it is being delivered: the program only sees it later.
	 */
	const subscribe = (queue, handle, object, name, type, flags, id) => {
		const sdl = Boolean(flags & EF.SDL);
		const listener = (e) => {
			const isKey = typeof e.key === 'string' && typeof e.code === 'string';
			const isMouse = typeof e.clientX === 'number' && typeof e.buttons === 'number';
			let key = 0, mods = 0, ev;

			if (rt.dead) {
				return;
			}
			if (isKey) {
				mods = sdl ? sdlMods(e) : domMods(e);
				key = sdl ? sdlKey(e) : domKey(e);
				if ((flags & EF.KEY_FILTER) && key !== id) {
					return;
				}
			} else if (isMouse) {
				mods = sdl ? sdlMods(e) : domMods(e);
			}
			if (!(flags & EF.PLAIN_KEYS) || !isKey || !(e.ctrlKey || e.metaKey || /^F[0-9]+$/.test(e.key))) {
				if (flags & EF.PREVENT_DEFAULT) {
					e.preventDefault();
				}
				if (flags & EF.STOP_PROPAGATION) {
					e.stopPropagation();
				}
			}
			if ((flags & EF.DISCARD) || (isKey && e.repeat && (flags & EF.NO_REPEAT))) {
				return;
			}
			ev = record(type, handle, Math.round(e.timeStamp) | 0);
			ev[F.ID] = id;
			ev[F.MOD] = mods;
			if (isKey) {
				ev[F.X] = e.location | 0;
				if (type === ET.NAMED) {
					ev[F.DX] = key;
				} else {
					ev[F.ID] = key;
				}
			} else if (isMouse) {
				const [x, y, sx, sy] = place(e, object);

				ev[F.X] = x;
				ev[F.Y] = y;
				ev[F.BUTTONS] = e.buttons | 0;
				if (typeof e.deltaY === 'number') {
					ev[F.DX] = wheel(e.deltaX, e.deltaMode);
					ev[F.DY] = wheel(e.deltaY, e.deltaMode);
				} else if (name === 'mousemove' || name === 'pointermove') {
					ev[F.DX] = Math.round((e.movementX || 0) * sx);
					ev[F.DY] = Math.round((e.movementY || 0) * sy);
				}
				if (type !== ET.NAMED && (name === 'mousedown' || name === 'mouseup' || name === 'click')) {
					ev[F.ID] = (e.button | 0) + (sdl ? 1 : 0);
				}
			} else if (type === ET.RESIZE) {
				ev[F.X] = view.innerWidth | 0;
				ev[F.Y] = view.innerHeight | 0;
			}
			post(queue, ev);
		};
		/* a listener that may prevent the default action must say so, or the browser does not wait for it */
		const options = { capture: Boolean(flags & EF.CAPTURE), passive: !(flags & EF.PREVENT_DEFAULT) };

		if (typeof object.addEventListener !== 'function') {
			throw new Error('events cannot be listened for on this');
		}
		if ((name === 'keydown' || name === 'keyup') && object instanceof view.HTMLElement && object.tabIndex < 0) {
			/* keys go to the element that has the keyboard, and this one could not get it */
			object.tabIndex = 0;
		}
		object.addEventListener(name, listener, options);
		queue.subs.push({ handle, object, name, listener, options });
		if ((flags & EF.GRAB) && name === 'mousedown' && typeof object.setPointerCapture === 'function') {
			/* the pointer stays with the element while a button is held, as with a window of its own */
			const grab = (e) => {
				try {
					object.setPointerCapture(e.pointerId);
				} catch (x) {
					/* a pointer that cannot be captured */
				}
			};

			object.addEventListener('pointerdown', grab);
			queue.subs.push({ handle, object, name: 'pointerdown', listener: grab, options: undefined });
		}
	};
	/* end the subscriptions of QUEUE (those made with HANDLE; all of them without one) */
	const unsubscribe = (queue, handle) => {
		queue.subs = queue.subs.filter((s) => {
			if (handle !== undefined && s.handle !== handle) {
				return true;
			}
			s.object.removeEventListener(s.name, s.listener, s.options);
			return false;
		});
	};
	const queueOf = (number, what) => {
		const queue = queues.get(number);

		if (queue === undefined || queue.closed) {
			fault(`${what}: ${number} is not an open queue`);
			return null;
		}
		return queue;
	};
	//}}}
	//{{{  animation frames
	/* frames are only asked of the browser while a process waits for one */
	let frames = 0, frameTime = 0, frameRequest = null;
	/* when the last frame began, in whole milliseconds as the browser counts them (frameTime is this as an INT) */
	let frameBegan = -1;
	/*
	 * Ask the browser for a frame.  A frame is the next one when it
	 * began later than the last: a browser that is behind runs the
	 * callbacks of one frame again for what was asked after their
	 * first run (Chrome does, on a busy machine), and a process that
	 * waits for the next frame is not to see the same one twice.
	 */
	const askFrame = () => {
		frameRequest = view.requestAnimationFrame((time) => {
			const began = Math.round(time);

			if (began <= frameBegan) {
				askFrame();
				return;
			}
			frameRequest = null;
			frameBegan = began;
			frames = (frames + 1) | 0;
			frameTime = began | 0;
			rt.event(rt.EV.FRAME);
		});
	};
	//}}}
	//{{{  canvases
	const canvasOf = (handle, what) => {
		const canvas = valueOf(handle, what);

		if (canvas === undefined) {
			return null;
		}
		if (!(canvas instanceof view.HTMLCanvasElement)) {
			fault(`${what}: handle ${handle} is not a canvas`);
			return null;
		}
		return canvas;
	};
	/*
	 * The drawing state that the canvas module starts from, where it is
	 * not the browser's: lines have square ends, so that a line of width
	 * one covers the pixels at both of its ends like those in between.
	 */
	const prepare = (context) => {
		context.lineCap = 'square';
	};
	/*
	 * The canvases that have been given that state, each with its
	 * context: a canvas can have several handles, and a program may
	 * change the state, which must not be undone when another handle of
	 * the canvas is first drawn with.
	 */
	const prepared = new WeakMap();
	/* the drawing context of a canvas (the browser keeps one for each canvas) */
	const contextOf = (handle, what) => {
		const e = entryOf(handle), canvas = canvasOf(handle, what);

		if (canvas === null) {
			return null;
		}
		if (!e.context) {
			e.context = canvas.getContext('2d');
			if (!e.context) {
				fault(`${what}: this canvas cannot be drawn on (it is used in another way)`);
				return null;
			}
			if (!prepared.has(canvas)) {
				prepared.set(canvas, e.context);
				prepare(e.context);
			}
		}
		return e.context;
	};
	const css = (rgb, alpha) =>
		`rgba(${(rgb >>> 16) & 0xff}, ${(rgb >>> 8) & 0xff}, ${rgb & 0xff}, ${Math.max(0, Math.min(255, alpha)) / 255})`;
	/* is this machine little-endian, as the program's memory always is */
	const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
	//}}}
	//{{{  terminals
	/*
	 * Terminal 0 is the one of the page, which the program's own
	 * keyboard and screen channels are connected to; the others are
	 * made by the program, and their keys are queued here until its
	 * keyboard process reads them.
	 */
	const terminals = new Map();
	let nextTerminal = 1;

	const terminalOf = (number, what) => {
		const t = terminals.get(number);

		if (t === undefined) {
			/* -1 is TERMINAL.NULL, what webterm.open gives when it cannot make a terminal */
			fault(`${what}: ${number === -1 ? 'TERMINAL.NULL' : number} is not an open terminal`);
			return null;
		}
		return t;
	};
	/* whether a terminal is one that the program made and has closed since */
	const closedTerminal = (number) => number > 0 && number < nextTerminal && !terminals.has(number);
	const watchSize = (number, t) => {
		/* the terminal says when its size has been changed, by this program or by the page */
		t.term.onResize = (cols, rows) => {
			for (const queue of t.watchers) {
				const ev = record(ET.RESIZE, 0, now());

				ev[F.ID] = number;
				ev[F.X] = cols;
				ev[F.Y] = rows;
				post(queue, ev);
			}
		};
	};

	if (page.terminal) {
		terminals.set(0, { term: page.terminal, box: page.terminal.element, title: null, input: null, watchers: [], own: false });
		watchSize(0, terminals.get(0));
	}
	//}}}
	//{{{  names of operations
	/*
	 * The operation of the libraries that a call of one of the functions
	 * below is, as the program wrote it: what a failure in it is called.
	 * A function that is several operations tells them apart by one of
	 * its arguments; a function that is not here is the operation of its
	 * own name (web_set_style is dom.set.style).
	 */
	const OPERATIONS = {
		/* dom.call wants a handle of the result, dom.invoke does not */
		web_call: (handle, ptr, len, argsPtr, count, wantResult) => (wantResult ? 'dom.call' : 'dom.invoke'),
		web_call_string: 'dom.invoke.string', web_call_numbers: 'dom.invoke.numbers', web_queue_open: 'dom.open.queue',
		web_queue_close: 'dom.close.queue', web_event_next: 'dom.wait.event', web_canvas_check: 'canvas.find',
		web_canvas_size: (handle, which) => (which < 2 ? 'canvas.get.size' : 'canvas.get.display.size'),
		web_canvas_resize: (handle, which) => (which === 0 ? 'canvas.set.size' : 'canvas.set.display.size'),
		web_canvas_colour: (handle, which) => (which === 0 ? 'canvas.set.fill' : 'canvas.set.stroke'),
		web_canvas_line_width: 'canvas.set.line.width', web_canvas_font: 'canvas.set.font',
		web_canvas_state: (handle, op) => ['canvas.save', 'canvas.restore', 'canvas.translate', 'canvas.rotate', 'canvas.scale'][op] || 'canvas.reset.transform',
		web_canvas_path: (handle, op) => ['canvas.begin.path', 'canvas.move.to', 'canvas.line.to', 'canvas.close.path', 'canvas.fill'][op] || 'canvas.stroke',
		web_canvas_rect: (handle, op) => ['canvas.fill.rect', 'canvas.stroke.rect', 'canvas.clear.rect'][op] || 'canvas.rect',
		web_canvas_text: (handle, op) => ['canvas.fill.text', 'canvas.stroke.text'][op] || 'canvas.measure.text',
		web_canvas_put: 'canvas.put.raster', web_canvas_get: 'canvas.get.pixels', web_term_size: 'webterm.get.size',
		web_term_resize: 'webterm.set.size', web_term_title: 'webterm.set.title',
		web_term_show: (number, shown) => (shown ? 'webterm.show' : 'webterm.hide'), web_term_write: 'webterm.screen',
		web_term_read: 'webterm.keyboard'
	};
	/* the operation that the function NAME is when it is called with ARGS */
	const operation = (name, ...args) => {
		const known = OPERATIONS[name];

		if (typeof known === 'function') {
			return known(...args);
		}
		return known || name.replace(/^web_canvas_/, 'canvas.').replace(/^web_term_/, 'webterm.').replace(/^web_/, 'dom.').replace(/_/g, '.');
	};
	//}}}

	const imports = {
		//{{{  handles and failures
		web_release(handle) {
			const e = entryOf(handle), index = handle & INDEX_MASK;

			if (e !== null && index >= FIXED) {
				for (const queue of queues.values()) {
					unsubscribe(queue, handle);
				}
				table[index] = { value: undefined, gen: (e.gen + 1) % GENERATIONS };
				freeEntries.push(index);
			}
		},
		web_valid: (handle) => (entryOf(handle) !== null ? 1 : 0),
		web_same(a, b) {
			const ea = entryOf(a), eb = entryOf(b);

			return ea !== null && eb !== null && ea.value === eb.value ? 1 : 0;
		},
		web_error_count: () => errorCount,
		web_error_text: () => keep(errorText),
		web_take_string(ptr, size) {
			const text = pending;

			pending = '';
			return size > 0 ? rt.setString(ptr, size, text) : 0;
		},
		//}}}
		//{{{  the document
		web_find(parent, ptr, len) {
			const node = valueOf(parent, 'dom.find');

			return node === undefined ? 0 : handleFor(node.querySelector(rt.getString(ptr, len)));
		},
		web_create: (ptr, len) => handleFor(doc.createElement(rt.getString(ptr, len))),
		web_add(parent, tagPtr, tagLen, textPtr, textLen) {
			const node = valueOf(parent, 'dom.add');

			if (node === undefined) {
				return 0;
			}

			const child = doc.createElement(rt.getString(tagPtr, tagLen));

			if (textLen > 0) {
				child.textContent = rt.getString(textPtr, textLen);
			}
			node.appendChild(child);
			return handleFor(child);
		},
		web_append(parent, child) {
			const node = valueOf(parent, 'dom.append'), other = valueOf(child, 'dom.append');

			if (node !== undefined && other !== undefined) {
				node.appendChild(other);
			}
		},
		web_insert_before(parent, child, before) {
			const node = valueOf(parent, 'dom.insert.before'), other = valueOf(child, 'dom.insert.before');
			const next = before === 0 ? null : valueOf(before, 'dom.insert.before');

			if (node !== undefined && other !== undefined && next !== undefined) {
				node.insertBefore(other, next);
			}
		},
		web_remove(handle) {
			const node = valueOf(handle, 'dom.remove');

			if (node !== undefined && node.parentNode) {
				node.parentNode.removeChild(node);
			}
		},
		web_set_attribute(handle, namePtr, nameLen, valuePtr, valueLen) {
			const node = valueOf(handle, 'dom.set.attribute');

			if (node !== undefined) {
				node.setAttribute(rt.getString(namePtr, nameLen), rt.getString(valuePtr, valueLen));
			}
		},
		web_get_attribute(handle, namePtr, nameLen) {
			const node = valueOf(handle, 'dom.get.attribute');

			return keep(node === undefined ? '' : node.getAttribute(rt.getString(namePtr, nameLen)));
		},
		web_remove_attribute(handle, namePtr, nameLen) {
			const node = valueOf(handle, 'dom.remove.attribute');

			if (node !== undefined) {
				node.removeAttribute(rt.getString(namePtr, nameLen));
			}
		},
		web_set_style(handle, namePtr, nameLen, valuePtr, valueLen) {
			const node = valueOf(handle, 'dom.set.style');

			if (node !== undefined) {
				if (valueLen > 0) {
					node.style.setProperty(rt.getString(namePtr, nameLen), rt.getString(valuePtr, valueLen));
				} else {
					node.style.removeProperty(rt.getString(namePtr, nameLen));
				}
			}
		},
		web_get_style(handle, namePtr, nameLen) {
			const node = valueOf(handle, 'dom.get.style');

			return keep(node === undefined ? '' : view.getComputedStyle(node).getPropertyValue(rt.getString(namePtr, nameLen)));
		},
		//}}}
		//{{{  properties and methods of any value
		web_get_string: (handle, ptr, len) => keep(getProperty(handle, ptr, len, 'dom.get.string')),
		web_set_string(handle, ptr, len, valuePtr, valueLen) {
			setProperty(handle, ptr, len, rt.getString(valuePtr, valueLen), 'dom.set.string');
		},
		web_get_int: (handle, ptr, len) => toInt(getProperty(handle, ptr, len, 'dom.get.int')),
		web_set_int(handle, ptr, len, value) {
			setProperty(handle, ptr, len, value, 'dom.set.int');
		},
		web_get_real: (handle, ptr, len) => toReal(getProperty(handle, ptr, len, 'dom.get.real')),
		web_set_real(handle, ptr, len, value) {
			setProperty(handle, ptr, len, value, 'dom.set.real');
		},
		web_get_bool: (handle, ptr, len) => (getProperty(handle, ptr, len, 'dom.get.bool') ? 1 : 0),
		web_set_bool(handle, ptr, len, value) {
			setProperty(handle, ptr, len, value !== 0, 'dom.set.bool');
		},
		web_get_node: (handle, ptr, len) => handleFor(getProperty(handle, ptr, len, 'dom.get.node')),
		web_set_node(handle, ptr, len, value) {
			const other = value === 0 ? null : valueOf(value, 'dom.set.node');

			if (other !== undefined) {
				setProperty(handle, ptr, len, other, 'dom.set.node');
			}
		},
		web_new_string: (ptr, len) => handleFor(rt.getString(ptr, len)),
		web_new_number: (number) => handleFor(number),
		web_call(handle, ptr, len, argsPtr, count, wantResult) {
			const what = operation('web_call', handle, ptr, len, argsPtr, count, wantResult);
			const handles = count > 0 ? Array.from(rt.words(argsPtr, count)) : [];
			const args = handles.map((h) => (h === 0 ? null : valueOf(h, what)));

			if (args.includes(undefined)) {
				return 0;
			}

			const result = callMethod(handle, ptr, len, args, what);

			return wantResult ? handleFor(result) : 0;
		},
		web_call_string(handle, ptr, len, argPtr, argLen) {
			callMethod(handle, ptr, len, [rt.getString(argPtr, argLen)], 'dom.invoke.string');
		},
		web_call_numbers(handle, ptr, len, argsPtr, count) {
			const args = [];

			for (let i = 0; i < count; i++) {
				args.push(rt.getF64(argsPtr + 8 * i));
			}
			callMethod(handle, ptr, len, args, 'dom.invoke.numbers');
		},
		//}}}
		//{{{  events and animation frames
		web_queue_open() {
			const number = nextQueue++;

			queues.set(number, { events: [], subs: [], closed: false, lost: 0 });
			return number;
		},
		web_queue_close(number) {
			const queue = queueOf(number, 'dom.close.queue');

			if (queue !== null) {
				unsubscribe(queue);
				for (const t of terminals.values()) {
					t.watchers = t.watchers.filter((q) => q !== queue);
				}
				queue.closed = true;
				if (queue.events.length === 0 && queue.lost === 0) {
					/* nothing is left to read: whoever asks from now on is told that the queue is gone */
					queues.delete(number);
				}
				/* a process may be waiting for an event of this queue: it gets the shutdown */
				rt.event(rt.EV.DOM);
			}
		},
		web_listen(number, handle, mask, flags) {
			const queue = queueOf(number, 'dom.listen'), object = valueOf(handle, 'dom.listen');

			if (queue !== null && object !== undefined) {
				for (const [type, name] of STANDARD) {
					if (mask & type) {
						subscribe(queue, handle, object, name, type, flags & ~EF.KEY_FILTER, 0);
					}
				}
			}
		},
		web_listen_named(number, handle, ptr, len, flags, id) {
			const queue = queueOf(number, 'dom.listen.named'), object = valueOf(handle, 'dom.listen.named');

			if (queue !== null && object !== undefined) {
				subscribe(queue, handle, object, rt.getString(ptr, len), ET.NAMED, flags, id);
			}
		},
		web_unlisten(number, handle) {
			const queue = queueOf(number, 'dom.unlisten');

			if (queue !== null) {
				unsubscribe(queue, handle);
			}
		},
		/* the next event of a queue into the record at PTR: 1, or 0 when there is none yet */
		web_event_next(number, ptr) {
			const queue = queues.get(number);
			let ev;

			if (queue === undefined) {
				ev = record(ET.SHUTDOWN, 0, now());
			} else if (queue.events.length > 0) {
				ev = queue.events.shift();
			} else if (queue.lost > 0) {
				ev = record(ET.OVERFLOW, 0, now());
				ev[F.ID] = queue.lost;
				queue.lost = 0;
			} else if (queue.closed) {
				queues.delete(number);
				ev = record(ET.SHUTDOWN, 0, now());
			} else {
				return 0;
			}
			rt.words(ptr, F.COUNT).set(ev);
			return 1;
		},
		web_frame_count: () => frames,
		web_frame_time: () => frameTime,
		//}}}
		//{{{  canvas
		web_canvas_open(width, height) {
			const canvas = doc.createElement('canvas');

			canvas.className = 'razor-web-canvas';
			canvas.width = Math.max(1, width);
			canvas.height = Math.max(1, height);
			showAt(canvas, canvas.width, canvas.height);
			page.stage.appendChild(canvas);

			const handle = handleFor(canvas);

			contextOf(handle, 'canvas.open');
			return handle;
		},
		/* whether a handle is a canvas; one that is has the drawing state of the module from here on */
		web_canvas_check(handle) {
			const e = entryOf(handle);

			if (e === null || !(e.value instanceof view.HTMLCanvasElement)) {
				return 0;
			}
			contextOf(handle, 'canvas.find');
			return 1;
		},
		/* 0, 1: width and height of the bitmap; 2, 3: of the box in the page that it is shown in (inside border and padding) */
		web_canvas_size(handle, which) {
			const canvas = canvasOf(handle, operation('web_canvas_size', handle, which));

			if (canvas === null) {
				return 0;
			}
			return which < 2 ? [canvas.width, canvas.height][which] | 0 : Math.round(layoutOf(canvas)[which]) | 0;
		},
		/* 0: the bitmap (which clears it and resets the drawing state); 1: the box in the page that it is shown in */
		web_canvas_resize(handle, which, width, height) {
			const canvas = canvasOf(handle, operation('web_canvas_resize', handle, which));

			if (canvas !== null && which === 0) {
				canvas.width = Math.max(1, width);
				canvas.height = Math.max(1, height);
				if (prepared.has(canvas)) {
					/* the browser has put its own drawing state back, whichever handle the canvas was drawn with */
					prepare(prepared.get(canvas));
				}
			} else if (canvas !== null) {
				showAt(canvas, width, height);
			}
		},
		/* 0: the colour that fills; 1: the colour of lines */
		web_canvas_colour(handle, which, rgb, alpha) {
			const context = contextOf(handle, operation('web_canvas_colour', handle, which));

			if (context !== null && which === 0) {
				context.fillStyle = css(rgb, alpha);
			} else if (context !== null) {
				context.strokeStyle = css(rgb, alpha);
			}
		},
		web_canvas_line_width(handle, width) {
			const context = contextOf(handle, 'canvas.set.line.width');

			if (context !== null) {
				context.lineWidth = width;
			}
		},
		web_canvas_font(handle, ptr, len) {
			const context = contextOf(handle, 'canvas.set.font');

			if (context !== null) {
				context.font = rt.getString(ptr, len);
			}
		},
		/* 0 save, 1 restore, 2 translate, 3 rotate, 4 scale, 5 no transformation */
		web_canvas_state(handle, op, a, b) {
			const context = contextOf(handle, operation('web_canvas_state', handle, op));

			if (context === null) {
				return;
			}
			switch (op) {
			case 0:
				context.save();
				break;
			case 1:
				context.restore();
				break;
			case 2:
				context.translate(a, b);
				break;
			case 3:
				context.rotate(a);
				break;
			case 4:
				context.scale(a, b);
				break;
			default:
				context.setTransform(1, 0, 0, 1, 0, 0);
				break;
			}
		},
		/*
		 * 0 begin, 1 move to, 2 line to, 3 close, 4 fill, 5 stroke.  A
		 * point is the middle of the pixel it names, so that a line of
		 * width one covers the pixels it runs through.
		 */
		web_canvas_path(handle, op, x, y) {
			const context = contextOf(handle, operation('web_canvas_path', handle, op));

			if (context === null) {
				return;
			}
			switch (op) {
			case 0:
				context.beginPath();
				break;
			case 1:
				context.moveTo(x + 0.5, y + 0.5);
				break;
			case 2:
				context.lineTo(x + 0.5, y + 0.5);
				break;
			case 3:
				context.closePath();
				break;
			case 4:
				context.fill();
				break;
			default:
				context.stroke();
				break;
			}
		},
		web_canvas_arc(handle, x, y, radius, from, to) {
			const context = contextOf(handle, 'canvas.arc');

			if (context !== null) {
				context.arc(x + 0.5, y + 0.5, Math.max(0, radius), from, to);
			}
		},
		/* 0 fill, 1 outline (the pixels along the edge of what 0 fills), 2 clear, 3 add to the path */
		web_canvas_rect(handle, op, x, y, width, height) {
			const context = contextOf(handle, operation('web_canvas_rect', handle, op));

			if (context === null) {
				return;
			}
			switch (op) {
			case 0:
				context.fillRect(x, y, width, height);
				break;
			case 1:
				context.strokeRect(x + 0.5, y + 0.5, width - 1, height - 1);
				break;
			case 2:
				context.clearRect(x, y, width, height);
				break;
			default:
				context.rect(x, y, width, height);
				break;
			}
		},
		web_canvas_line(handle, x0, y0, x1, y1) {
			const context = contextOf(handle, 'canvas.line');

			if (context !== null) {
				context.beginPath();
				context.moveTo(x0 + 0.5, y0 + 0.5);
				context.lineTo(x1 + 0.5, y1 + 0.5);
				context.stroke();
			}
		},
		/* 0 filled, 1 outlined, 2 not drawn; the width of the text, rounded up */
		web_canvas_text(handle, op, ptr, len, x, y) {
			const context = contextOf(handle, operation('web_canvas_text', handle, op));

			if (context === null) {
				return 0;
			}

			const text = rt.getString(ptr, len);

			if (op === 0) {
				context.fillText(text, x, y);
			} else if (op === 1) {
				context.strokeText(text, x, y);
			}
			return Math.ceil(context.measureText(text).width);
		},
		/*
		 * Draw the WIDTH x HEIGHT pixels at (SX, SY) of a raster at (DX,
		 * DY).  A raster is words #AARRGGBB, which are the bytes B G R A
		 * in the program's memory, and its pixels are opaque whatever A
		 * is (programs leave it 0); the canvas takes the bytes R G B A.
		 * The pixels are copied into an image of the plug-in's own: a
		 * view of the program's memory is only good until the program
		 * runs again.
		 */
		web_canvas_put(handle, ptr, rasterWidth, rasterHeight, sx, sy, width, height, dx, dy) {
			const e = entryOf(handle), context = contextOf(handle, 'canvas.put.raster');

			if (context === null) {
				return;
			}
			if (sx < 0 || sy < 0 || width < 0 || height < 0 || sx + width > rasterWidth || sy + height > rasterHeight) {
				fault('canvas.put.raster: the rectangle is not inside the raster');
				return;
			}
			if (width === 0 || height === 0) {
				return;
			}
			if (!e.image || e.image.width !== width || e.image.height !== height) {
				e.image = context.createImageData(width, height);
			}

			const from = rt.bytes(ptr, 4 * rasterWidth * rasterHeight), to = e.image.data;

			if (littleEndian && (from.byteOffset & 3) === 0) {
				const words = new Uint32Array(from.buffer, from.byteOffset, rasterWidth * rasterHeight);
				const out = new Uint32Array(to.buffer, to.byteOffset, width * height);

				for (let y = 0, o = 0; y < height; y++) {
					for (let x = 0, i = (sy + y) * rasterWidth + sx; x < width; x++, i++, o++) {
						const p = words[i];

						out[o] = 0xff000000 | ((p & 0xff) << 16) | (p & 0xff00) | ((p >>> 16) & 0xff);
					}
				}
			} else {
				for (let y = 0, o = 0; y < height; y++) {
					for (let x = 0, i = 4 * ((sy + y) * rasterWidth + sx); x < width; x++, i += 4, o += 4) {
						to[o] = from[i + 2];
						to[o + 1] = from[i + 1];
						to[o + 2] = from[i];
						to[o + 3] = 255;
					}
				}
			}
			context.putImageData(e.image, dx, dy);
		},
		/* the WIDTH x HEIGHT pixels of the canvas at (X, Y), as words #AARRGGBB with the A that the canvas has */
		web_canvas_get(handle, x, y, ptr, width, height) {
			const context = contextOf(handle, 'canvas.get.pixels');

			if (context === null || width <= 0 || height <= 0) {
				return;
			}

			const from = context.getImageData(x, y, width, height).data, to = rt.bytes(ptr, 4 * width * height);

			for (let i = 0; i < 4 * width * height; i += 4) {
				to[i] = from[i + 2];
				to[i + 1] = from[i + 1];
				to[i + 2] = from[i];
				to[i + 3] = from[i + 3];
			}
		},
		//}}}
		//{{{  terminals
		/* a further terminal, below the others; -1 if the page cannot make one */
		web_term_open(cols, rows) {
			if (!page.Terminal || typeof page.Terminal.create !== 'function') {
				fault('webterm.open: this page cannot make terminals');
				return -1;
			}

			const number = nextTerminal++;
			const box = doc.createElement('div'), caption = doc.createElement('div'), title = doc.createElement('span');
			const t = { term: null, box, title, input: [], watchers: [], own: true, listening: false };

			box.className = 'razor-web-box razor-web-terminal';
			caption.className = 'razor-web-caption';
			title.className = 'razor-web-title';
			caption.appendChild(title);
			box.appendChild(caption);
			page.root.appendChild(box);
			t.term = page.Terminal.create(box, { cols: Math.max(2, cols), rows: Math.max(1, rows) });
			t.term.onData = (bytes) => {
				for (const b of bytes) {
					if (t.input.length < INPUT_ROOM) {
						t.input.push(b);
					}
				}
				rt.event(rt.EV.DOM);
			};
			terminals.set(number, t);
			watchSize(number, t);
			return number;
		},
		web_term_close(number) {
			const t = terminalOf(number, 'webterm.close');

			if (t !== null && !t.own) {
				fault('webterm.close: TERMINAL.DEFAULT cannot be closed');
			} else if (t !== null) {
				terminals.delete(number);
				t.term.onData = null;
				t.term.onResize = null;
				t.term.dispose();
				t.box.remove();
				/* its keyboard process may be waiting for a key */
				rt.event(rt.EV.DOM);
			}
		},
		/* 0: columns; 1: rows */
		web_term_size(number, which) {
			const t = terminalOf(number, 'webterm.get.size');

			return t === null ? 0 : which === 0 ? t.term.screen.cols : t.term.screen.rows;
		},
		web_term_resize(number, cols, rows) {
			const t = terminalOf(number, 'webterm.set.size');

			if (t !== null) {
				t.term.resize(cols, rows);
			}
		},
		/* the terminal of the page has the page's title; the others have a line of their own */
		web_term_title(number, ptr, len) {
			const t = terminalOf(number, 'webterm.set.title');

			if (t !== null && t.title !== null) {
				t.title.textContent = rt.getString(ptr, len);
			} else if (t !== null) {
				doc.title = rt.getString(ptr, len);
			}
		},
		web_term_show(number, shown) {
			const t = terminalOf(number, operation('web_term_show', number, shown));

			if (t !== null) {
				t.box.style.display = shown ? '' : 'none';
			}
		},
		/* to another place of the page; an element that is moved loses the keyboard, and a terminal should not */
		web_term_place(number, parent) {
			const t = terminalOf(number, 'webterm.place'), node = valueOf(parent, 'webterm.place');

			if (t !== null && node !== undefined) {
				const focused = t.term.focused;

				node.appendChild(t.box);
				if (focused) {
					t.term.focus();
				}
			}
		},
		/* the element that is the terminal in the page */
		web_term_node(number) {
			const t = terminalOf(number, 'webterm.node');

			return t === null ? 0 : handleFor(t.box);
		},
		web_term_write(number, ptr, len) {
			/* what is written to a terminal that has been closed is dropped */
			const t = closedTerminal(number) ? null : terminalOf(number, 'webterm.screen');

			if (t !== null && !t.own) {
				fault('webterm.screen: TERMINAL.DEFAULT is written to by the screen channel of the program, not by webterm.screen');
			} else if (t !== null && len > 0) {
				t.term.write(rt.getBytes(ptr, len));
			}
		},
		/*
		 * The next byte typed into a terminal; -1 none yet; -2 there will be
		 * none: the terminal has been closed, or it is not one that the
		 * program made (which is a failure)
		 */
		web_term_read(number) {
			const t = closedTerminal(number) ? null : terminalOf(number, 'webterm.keyboard');

			if (t !== null && !t.own) {
				fault('webterm.keyboard: the keys of TERMINAL.DEFAULT come on the keyboard channel of the program, not from webterm.keyboard');
			}
			if (t === null || !t.own) {
				return -2;
			}
			if (!t.listening) {
				/* the keyboard of a terminal is off until something reads it */
				t.listening = true;
				t.term.setInputEnabled(true);
				t.term.setCursorEnabled(true);
			}
			return t.input.length > 0 ? t.input.shift() : -1;
		},
		web_term_listen(queueNumber, number) {
			const queue = queueOf(queueNumber, 'webterm.listen'), t = terminalOf(number, 'webterm.listen');

			if (queue !== null && t !== null && !t.watchers.includes(queue)) {
				t.watchers.push(queue);
			}
		}
		//}}}
	};

	/* what was thrown, as a text: anything can be thrown, also a value that cannot be made into one */
	const describe = (e) => {
		try {
			return e !== null && typeof e === 'object' && typeof e.message === 'string' ? e.message : String(e);
		} catch (x) {
			return 'a value without a text was thrown';
		}
	};

	/*
	 * What the browser refuses (a selector it cannot parse, a node that
	 * cannot go where it is put) is a failure of the operation, not the
	 * end of the program, and so is anything else that a function of the
	 * page throws: an error of another window (an iframe), or a value that
	 * is no error at all.  Only the end of the program itself goes on out.
	 */
	for (const name of Object.keys(imports)) {
		const fn = imports[name];

		imports[name] = (...args) => {
			try {
				return fn(...args);
			} catch (e) {
				if (rt.dead || rt.isUnwinding(e)) {
					/* the program is ending */
					throw e;
				}
				fault(`${operation(name, ...args)}: ${describe(e)}`);
				return 0;
			}
		};
	}

	return {
		name: 'web',
		caps: rt.CAP.DOM | rt.CAP.CANVAS | rt.CAP.FRAME,
		imports,
		start() {
			if (!doc.getElementById(STYLE_ID)) {
				const style = doc.createElement('style');

				style.id = STYLE_ID;
				style.textContent = STYLE;
				doc.head.appendChild(style);
			}
		},
		/* the program has run for a while; WAITING: what its parked calls wait for */
		afterRun(status, waiting) {
			if ((waiting & rt.EV.FRAME) && frameRequest === null) {
				askFrame();
			}
		},
		/* the program has ended: nothing may call it any more, and what it made stays as it is */
		exit() {
			if (frameRequest !== null) {
				view.cancelAnimationFrame(frameRequest);
				frameRequest = null;
			}
			for (const queue of queues.values()) {
				unsubscribe(queue);
			}
			for (const t of terminals.values()) {
				t.term.onResize = null;
				if (t.own) {
					t.term.onData = null;
					t.term.setInputEnabled(false);
					t.term.setCursorEnabled(false);
					t.term.finish();
				}
			}
		}
	};
};

export default RazorWebPlugin;
