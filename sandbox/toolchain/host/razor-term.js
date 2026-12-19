/*
 *	razor-term.js -- Razor WebAssembly host: a terminal for browser pages
 *	Copyright (C) 2026 The Razor developers
 *
 *	What occam programs expect of the terminal behind their screen,
 *	error and keyboard channels: a character grid that understands the
 *	control characters and escape sequences the libraries emit (cursor
 *	movement, erasing, colours), and a keyboard that delivers one byte
 *	per key without echo.
 *
 *	Screen is the grid and the escape-sequence interpreter and uses no
 *	DOM, so that it can be tested (and used) without a browser;
 *	keyBytes and pasteBytes translate input; create () makes the
 *	widget.
 *
 *	No import statement and one export, as the last line (see
 *	razor-rt.js).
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

const RazorTerminal = (() => {

//{{{  attributes
/*
 *	The attributes of a cell in one number: foreground colour in bits
 *	0-4 and background colour in bits 5-9 (0-7 the ANSI colours, 8-15
 *	their bright versions, 16 the terminal's default), flags above.
 */
const COLOUR_DEFAULT = 16;
const BOLD = 1 << 10, DIM = 1 << 11, BLINK = 1 << 12, INVERSE = 1 << 13, UNDERLINE = 1 << 14;
const ATTR_DEFAULT = COLOUR_DEFAULT | (COLOUR_DEFAULT << 5);

const attrFg = (a) => a & 31;
const attrBg = (a) => (a >> 5) & 31;
//}}}
//{{{  class Screen
/* parser states */
const GROUND = 0, ESCAPE = 1, CSI = 2, STRING = 3, STRING_ESCAPE = 4, CHARSET = 5;

class Screen {
	//{{{  constructor(cols, rows, options)
	/*
	 *	The size is taken as resize () takes it: whole numbers, at least
	 *	2 columns and 1 row.  options.scrollback: lines kept after they
	 *	have scrolled off the top (default 1000)
	 */
	constructor(cols = 80, rows = 25, options = {}) {
		this.cols = Math.max(2, cols | 0);
		this.rows = Math.max(1, rows | 0);
		this.scrollbackLimit = options.scrollback ?? 1000;
		this.decoder = new TextDecoder('utf-8');
		this.lines = [];
		for (let y = 0; y < this.rows; y++) {
			this.lines.push(this.blankLine(ATTR_DEFAULT));
		}
		/* lines that scrolled off the top, oldest first */
		this.scrollback = [];
		/* for whoever displays the screen: see takeChanges () */
		this.dirty = new Set();
		this.pushed = [];
		this.dropped = 0;
		this.cleared = false;
		this.bells = 0;
		this.reset();
	}
	//}}}
	//{{{  reset()
	/* everything as at the start, except the scrolled-off lines */
	reset() {
		this.x = 0;
		this.y = 0;
		this.attr = ATTR_DEFAULT;
		this.wrapPending = false;
		this.autoWrap = true;
		this.cursorVisible = true;
		this.saved = { x: 0, y: 0, attr: ATTR_DEFAULT };
		this.state = GROUND;
		this.params = '';
		for (let y = 0; y < this.rows; y++) {
			this.eraseInLine(y, 0, this.cols);
		}
	}
	//}}}
	//{{{  lines
	blankLine(attr) {
		return { text: new Array(this.cols).fill(' '), attr: new Int32Array(this.cols).fill(attr) };
	}
	/* erased cells keep the background colour that is in force */
	eraseAttr() {
		return (this.attr & (31 << 5)) | COLOUR_DEFAULT;
	}
	eraseInLine(y, from, to) {
		const line = this.lines[y];

		line.text.fill(' ', from, to);
		line.attr.fill(this.eraseAttr(), from, to);
		this.dirty.add(y);
	}
	/* the top line leaves the screen, a blank one comes in at the bottom */
	scrollUp() {
		const top = this.lines.shift();

		if (this.scrollbackLimit > 0) {
			this.scrollback.push(top);
			this.pushed.push(top);
			if (this.scrollback.length > this.scrollbackLimit) {
				this.scrollback.shift();
				if (this.pushed.length > this.scrollbackLimit) {
					this.pushed.shift();
				} else {
					this.dropped++;
				}
			}
		}
		this.lines.push(this.blankLine(this.eraseAttr()));
		this.markAll();
	}
	scrollDown() {
		this.lines.pop();
		this.lines.unshift(this.blankLine(this.eraseAttr()));
		this.markAll();
	}
	markAll() {
		for (let y = 0; y < this.rows; y++) {
			this.dirty.add(y);
		}
	}
	//}}}
	//{{{  resize(cols, rows)
	resize(cols, rows) {
		cols = Math.max(2, cols | 0);
		rows = Math.max(1, rows | 0);
		for (const line of [...this.lines, ...this.scrollback]) {
			const text = line.text.slice(0, cols), attr = new Int32Array(cols).fill(ATTR_DEFAULT);

			while (text.length < cols) {
				text.push(' ');
			}
			attr.set(line.attr.subarray(0, Math.min(cols, line.attr.length)));
			line.text = text;
			line.attr = attr;
		}
		this.cols = cols;
		/* lines go from the top when the screen shrinks (the cursor stays in view) and come in at the bottom when it grows */
		while (this.lines.length > rows) {
			if (this.y > 0) {
				this.y--;
				this.scrollUpForResize();
			} else {
				this.lines.pop();
			}
		}
		while (this.lines.length < rows) {
			this.lines.push(this.blankLine(ATTR_DEFAULT));
		}
		this.rows = rows;
		this.x = Math.min(this.x, cols - 1);
		this.y = Math.min(this.y, rows - 1);
		this.wrapPending = false;
		this.cleared = true;
		this.markAll();
	}
	scrollUpForResize() {
		const top = this.lines.shift();

		if (this.scrollbackLimit > 0) {
			this.scrollback.push(top);
			if (this.scrollback.length > this.scrollbackLimit) {
				this.scrollback.shift();
			}
		}
	}
	//}}}
	//{{{  write(data)
	/*
	 *	Output of the program: bytes (UTF-8, in pieces of any size) or a
	 *	string.
	 */
	write(data) {
		const text = typeof data === 'string' ? data : this.decoder.decode(data, { stream: true });

		for (const ch of text) {
			this.put(ch);
		}
	}
	/* the program has ended: nothing more completes what is half received */
	finish() {
		const rest = this.decoder.decode();

		this.state = GROUND;
		this.params = '';
		for (const ch of rest) {
			this.put(ch);
		}
	}
	//}}}
	//{{{  put(ch)
	/* one character of output */
	put(ch) {
		const code = ch.codePointAt(0);

		//{{{  control characters act at once, also in the middle of an escape sequence
		if (code < 32 || code === 127) {
			if (this.state === STRING || this.state === STRING_ESCAPE) {
				/* a string (a window title, say) is ignored up to its end */
				if (code === 7) {
					this.state = GROUND;
				} else {
					this.state = code === 27 ? STRING_ESCAPE : STRING;
				}
				return;
			}
			switch (code) {
			case 7:
				this.bells++;
				break;
			case 8:
				if (this.x > 0) {
					this.x--;
				}
				this.wrapPending = false;
				this.dirty.add(this.y);
				break;
			case 9:
				this.x = Math.min(this.cols - 1, (this.x & ~7) + 8);
				this.wrapPending = false;
				this.dirty.add(this.y);
				break;
			case 10:
			case 11:
			case 12:
				/*
				 * Programs send a bare newline and rely on the
				 * terminal driver to add the carriage return;
				 * there is no driver here.
				 */
				this.x = 0;
				this.lineFeed();
				break;
			case 13:
				this.x = 0;
				this.wrapPending = false;
				this.dirty.add(this.y);
				break;
			case 24:
			case 26:
				this.state = GROUND;
				break;
			case 27:
				this.state = ESCAPE;
				this.params = '';
				break;
			}
			return;
		}
		//}}}
		switch (this.state) {
		case GROUND:
			this.print(ch);
			break;
		case ESCAPE:
			if (ch === '[') {
				this.state = CSI;
				this.params = '';
			} else if (ch === ']' || ch === 'P' || ch === '^' || ch === '_' || ch === 'X') {
				this.state = STRING;
			} else if (code >= 0x20 && code <= 0x2f) {
				/* a character-set selection and the like: one more character follows */
				this.state = CHARSET;
			} else {
				this.state = GROUND;
				this.escape(ch);
			}
			break;
		case CHARSET:
			if (!(code >= 0x20 && code <= 0x2f)) {
				this.state = GROUND;
			}
			break;
		case CSI:
			if (code >= 0x40 && code <= 0x7e) {
				this.state = GROUND;
				this.control(ch);
			} else if (code >= 0x20 && code <= 0x3f && this.params.length < 64) {
				this.params += ch;
			} else {
				this.state = GROUND;
			}
			break;
		case STRING:
			break;
		case STRING_ESCAPE:
			/* ESC \ ends a string; anything else is still inside it */
			this.state = ch === '\\' ? GROUND : STRING;
			break;
		}
	}
	//}}}
	//{{{  print(ch), lineFeed()
	print(ch) {
		const line = this.lines[this.y];

		if (this.wrapPending) {
			/* the previous character filled the last column: the line is only broken now */
			this.wrapPending = false;
			this.x = 0;
			this.lineFeed();
			this.print(ch);
			return;
		}
		line.text[this.x] = ch;
		line.attr[this.x] = this.attr;
		this.dirty.add(this.y);
		if (this.x < this.cols - 1) {
			this.x++;
		} else if (this.autoWrap) {
			this.wrapPending = true;
		}
	}
	lineFeed() {
		this.wrapPending = false;
		this.dirty.add(this.y);
		if (this.y < this.rows - 1) {
			this.y++;
			this.dirty.add(this.y);
		} else {
			this.scrollUp();
		}
	}
	//}}}
	//{{{  escape(ch): ESC followed by one character
	escape(ch) {
		switch (ch) {
		case 'c':
			this.reset();
			this.cleared = true;
			break;
		case '7':
			this.saved = { x: this.x, y: this.y, attr: this.attr };
			break;
		case '8':
			this.moveTo(this.saved.x, this.saved.y);
			this.attr = this.saved.attr;
			break;
		case 'D':
			this.lineFeed();
			break;
		case 'E':
			this.x = 0;
			this.lineFeed();
			break;
		case 'M':
			if (this.y > 0) {
				this.moveTo(this.x, this.y - 1);
			} else {
				this.scrollDown();
			}
			break;
		}
	}
	//}}}
	//{{{  control(final): ESC [ parameters final
	moveTo(x, y) {
		this.dirty.add(this.y);
		this.x = Math.max(0, Math.min(this.cols - 1, x));
		this.y = Math.max(0, Math.min(this.rows - 1, y));
		this.wrapPending = false;
		this.dirty.add(this.y);
	}
	control(final) {
		const isPrivate = this.params.startsWith('?');
		const p = this.params.replace(/[^0-9;]/g, '').split(';').map((s) => (s === '' ? 0 : parseInt(s, 10)));
		const n = Math.max(1, p[0] || 0);

		if (isPrivate) {
			if (final === 'h' || final === 'l') {
				for (const mode of p) {
					if (mode === 25) {
						this.cursorVisible = final === 'h';
						this.dirty.add(this.y);
					} else if (mode === 7) {
						this.autoWrap = final === 'h';
					}
				}
			}
			return;
		}
		if (/[ -/]/.test(this.params)) {
			/* sequences with intermediate characters are none of ours */
			return;
		}
		switch (final) {
		case 'H':
		case 'f':
			this.moveTo((p[1] || 1) - 1, (p[0] || 1) - 1);
			break;
		case 'A':
			this.moveTo(this.x, this.y - n);
			break;
		case 'B':
		case 'e':
			this.moveTo(this.x, this.y + n);
			break;
		case 'C':
		case 'a':
			this.moveTo(this.x + n, this.y);
			break;
		case 'D':
			this.moveTo(this.x - n, this.y);
			break;
		case 'E':
			this.moveTo(0, this.y + n);
			break;
		case 'F':
			this.moveTo(0, this.y - n);
			break;
		case 'G':
		case '`':
			this.moveTo(n - 1, this.y);
			break;
		case 'd':
			this.moveTo(this.x, n - 1);
			break;
		case 'J':
			if (p[0] === 0) {
				this.eraseInLine(this.y, this.x, this.cols);
				for (let y = this.y + 1; y < this.rows; y++) {
					this.eraseInLine(y, 0, this.cols);
				}
			} else if (p[0] === 1) {
				for (let y = 0; y < this.y; y++) {
					this.eraseInLine(y, 0, this.cols);
				}
				this.eraseInLine(this.y, 0, this.x + 1);
			} else if (p[0] === 2 || p[0] === 3) {
				for (let y = 0; y < this.rows; y++) {
					this.eraseInLine(y, 0, this.cols);
				}
				if (p[0] === 3) {
					this.scrollback = [];
					this.pushed = [];
					this.dropped = 0;
					this.cleared = true;
				}
			}
			this.wrapPending = false;
			break;
		case 'K':
			if (p[0] === 0) {
				this.eraseInLine(this.y, this.x, this.cols);
			} else if (p[0] === 1) {
				this.eraseInLine(this.y, 0, this.x + 1);
			} else if (p[0] === 2) {
				this.eraseInLine(this.y, 0, this.cols);
			}
			this.wrapPending = false;
			break;
		case 'X':
			this.eraseInLine(this.y, this.x, Math.min(this.cols, this.x + n));
			break;
		case 'S':
			for (let i = 0; i < Math.min(n, this.rows); i++) {
				this.scrollUp();
			}
			break;
		case 'T':
			for (let i = 0; i < Math.min(n, this.rows); i++) {
				this.scrollDown();
			}
			break;
		case 's':
			this.saved = { x: this.x, y: this.y, attr: this.attr };
			break;
		case 'u':
			this.moveTo(this.saved.x, this.saved.y);
			this.attr = this.saved.attr;
			break;
		case 'm':
			this.rendition(p);
			break;
		}
	}
	//}}}
	//{{{  rendition(p): colours and emphasis
	rendition(p) {
		for (let i = 0; i < p.length; i++) {
			const v = p[i];

			if (v === 0) {
				this.attr = ATTR_DEFAULT;
			} else if (v === 1) {
				this.attr |= BOLD;
			} else if (v === 2) {
				this.attr |= DIM;
			} else if (v === 4) {
				this.attr |= UNDERLINE;
			} else if (v === 5 || v === 6) {
				this.attr |= BLINK;
			} else if (v === 7) {
				this.attr |= INVERSE;
			} else if (v === 22) {
				this.attr &= ~(BOLD | DIM);
			} else if (v === 24) {
				this.attr &= ~UNDERLINE;
			} else if (v === 25) {
				this.attr &= ~BLINK;
			} else if (v === 27) {
				this.attr &= ~INVERSE;
			} else if (v >= 30 && v <= 37) {
				this.attr = (this.attr & ~31) | (v - 30);
			} else if (v === 39) {
				this.attr = (this.attr & ~31) | COLOUR_DEFAULT;
			} else if (v >= 40 && v <= 47) {
				this.attr = (this.attr & ~(31 << 5)) | ((v - 40) << 5);
			} else if (v === 49) {
				this.attr = (this.attr & ~(31 << 5)) | (COLOUR_DEFAULT << 5);
			} else if (v >= 90 && v <= 97) {
				this.attr = (this.attr & ~31) | (v - 90 + 8);
			} else if (v >= 100 && v <= 107) {
				this.attr = (this.attr & ~(31 << 5)) | ((v - 100 + 8) << 5);
			} else if (v === 38 || v === 48) {
				/* colours beyond the sixteen: the first sixteen of the 256 are ours, the rest is skipped */
				if (p[i + 1] === 5) {
					if (p[i + 2] < 16) {
						this.attr = v === 38 ? (this.attr & ~31) | p[i + 2] : (this.attr & ~(31 << 5)) | (p[i + 2] << 5);
					}
					i += 2;
				} else if (p[i + 1] === 2) {
					i += 4;
				}
			}
		}
	}
	//}}}
	//{{{  reading the screen
	/* the text of line Y of the screen, without the blanks at its end */
	lineText(y) {
		return this.lines[y].text.join('').replace(/ +$/, '');
	}
	/* the screen as text: one line each, blank lines at the end left out */
	text() {
		const out = [];

		for (let y = 0; y < this.rows; y++) {
			out.push(this.lineText(y));
		}
		while (out.length > 0 && out[out.length - 1] === '') {
			out.pop();
		}
		return out.join('\n');
	}
	/* the same for everything, scrolled-off lines first */
	allText() {
		const back = this.scrollback.map((line) => line.text.join('').replace(/ +$/, ''));
		const screen = this.text();

		return back.concat(screen === '' ? [] : [screen]).join('\n');
	}
	/* the cell at column X of line Y, with its attributes spelled out */
	cell(x, y) {
		const a = this.lines[y].attr[x];

		return {
			ch: this.lines[y].text[x],
			fg: attrFg(a) === COLOUR_DEFAULT ? null : attrFg(a),
			bg: attrBg(a) === COLOUR_DEFAULT ? null : attrBg(a),
			bold: (a & BOLD) !== 0,
			dim: (a & DIM) !== 0,
			blink: (a & BLINK) !== 0,
			inverse: (a & INVERSE) !== 0,
			underline: (a & UNDERLINE) !== 0
		};
	}
	/*
	 *	What changed since the last call, for a display: the numbers of
	 *	the screen lines to draw again, the lines that scrolled off
	 *	(oldest first), how many older scrolled-off lines were dropped,
	 *	whether everything should be drawn afresh, and the bells rung.
	 */
	takeChanges() {
		const changes = { lines: [...this.dirty].sort((a, b) => a - b), pushed: this.pushed, dropped: this.dropped, cleared: this.cleared, bells: this.bells };

		this.dirty = new Set();
		this.pushed = [];
		this.dropped = 0;
		this.cleared = false;
		this.bells = 0;
		return changes;
	}
	//}}}
}
//}}}
//{{{  function keyBytes(event), function pasteBytes(text)
const encoder = new TextEncoder();

const KEY_SEQUENCES = {
	Enter: [10],
	Backspace: [127],
	Tab: [9],
	Escape: [27],
	ArrowUp: [27, 91, 65],
	ArrowDown: [27, 91, 66],
	ArrowRight: [27, 91, 67],
	ArrowLeft: [27, 91, 68],
	Home: [27, 91, 72],
	End: [27, 91, 70],
	Insert: [27, 91, 50, 126],
	Delete: [27, 91, 51, 126]
};

/*
 *	The bytes a key press sends to the program, or null when the key is
 *	not the terminal's (and its usual effect in the page must stay).
 *	EVENT is a keydown event (key, code, ctrlKey, altKey, shiftKey and
 *	metaKey are used).  options.mac says that this is a Macintosh
 *	keyboard, where Control is free of browser shortcuts and Option
 *	composes characters.  There is no echo, Enter is a line feed as the
 *	native terminal driver delivers it, and an arrow key arrives as its
 *	three bytes together.
 */
function keyBytes(event, options = {}) {
	const key = event.key;

	if (event.metaKey || event.isComposing || typeof key !== 'string') {
		return null;
	}
	if (key === 'Tab' && event.shiftKey) {
		/* the way out of the terminal for somebody who moves the focus with the keyboard */
		return null;
	}
	if (event.ctrlKey && !event.altKey) {
		let c;

		if (key.length !== 1) {
			return KEY_SEQUENCES[key] || null;
		}
		c = key.toUpperCase().charCodeAt(0);
		if (c > 127 && /^Key[A-Z]$/.test(event.code || '')) {
			/* a keyboard layout without Latin letters: the position of the key decides */
			c = event.code.charCodeAt(3);
		}
		if (c === 86 && !options.mac) {
			/* Control-V is the paste key there */
			return null;
		}
		if (c >= 64 && c <= 95) {
			return [c & 31];
		}
		return key === ' ' ? [0] : key === '?' ? [127] : null;
	}
	if (event.altKey && !event.ctrlKey && !options.mac) {
		/* Alt with a key belongs to the browser's menus (AltGr arrives as Control with Alt, or as neither) */
		return null;
	}
	if (KEY_SEQUENCES[key]) {
		return KEY_SEQUENCES[key];
	}
	/* a character; the byte 255, which occam programs read as end of input, cannot occur in UTF-8 */
	return [...key].length === 1 ? [...encoder.encode(key)] : null;
}

/* pasted text as keys: every kind of line end is one Enter */
function pasteBytes(text) {
	return [...encoder.encode(String(text).replace(/\r\n?/g, '\n'))];
}
//}}}
//{{{  the widget
const STYLE_ID = 'razor-term-style';

const PALETTE = [
	'#1e1e1e', '#d34a43', '#3fa66b', '#c9a227', '#3f7fd6', '#b55fc0', '#2fa7b8', '#cfcfcf',
	'#6b6b6b', '#f0706a', '#5fd08f', '#ecd35a', '#6ea5f0', '#d58be0', '#5fd0df', '#ffffff'
];

const STYLE = `
.razor-term {
	--razor-term-fg: #d8d8d2;
	--razor-term-bg: #16181b;
	--razor-term-font-size: 14px;
	--razor-term-line: 18px;
	--razor-term-cols: 80;
	--razor-term-rows: 25;
	position: relative;
	display: inline-block;
	vertical-align: top;
	box-sizing: content-box;
	height: calc(var(--razor-term-rows) * var(--razor-term-line));
	overflow-y: scroll;
	overflow-x: hidden;
	padding: 6px 8px;
	font-family: ui-monospace, "SF Mono", Menlo, Consolas, "DejaVu Sans Mono", "Liberation Mono", monospace;
	font-size: var(--razor-term-font-size);
	line-height: var(--razor-term-line);
	font-variant-ligatures: none;
	text-align: left;
	color: var(--razor-term-fg);
	background: var(--razor-term-bg);
	cursor: text;
	outline: none;
}
.razor-term-row {
	white-space: pre;
	width: calc(var(--razor-term-cols) * 1ch);
	height: var(--razor-term-line);
}
.razor-term-input {
	position: absolute;
	left: 0; top: 0;
	width: 1ch; height: var(--razor-term-line);
	padding: 0; margin: 0; border: 0;
	opacity: 0;
	resize: none;
	overflow: hidden;
	font: inherit;
	color: transparent;
	background: transparent;
	outline: none;
	pointer-events: none;
}
.razor-term .rt-bold { font-weight: bold; }
.razor-term .rt-dim { opacity: 0.6; }
.razor-term .rt-ul { text-decoration: underline; }
.razor-term .rt-blink { animation: razor-term-blink 1s steps(2, start) infinite; }
.razor-term .rt-fi { color: var(--razor-term-bg); }
.razor-term .rt-bi { background: var(--razor-term-fg); }
.razor-term-bell { filter: brightness(1.6); }
@keyframes razor-term-blink { to { visibility: hidden; } }
@media (prefers-reduced-motion: reduce) {
	.razor-term .rt-blink { animation: none; }
}
${PALETTE.map((c, i) => `.razor-term .rt-f${i} { color: ${c}; }\n.razor-term .rt-b${i} { background: ${c}; }`).join('\n')}
.razor-term .razor-term-cursor { outline: 1px solid var(--razor-term-fg); outline-offset: -1px; }
.razor-term.razor-term-focused .razor-term-cursor {
	outline: none;
	color: var(--razor-term-bg);
	background: var(--razor-term-fg);
}
`;

/* the class names that draw a cell with attributes A */
function attrClasses(a) {
	let fg = attrFg(a), bg = attrBg(a);
	const names = [];

	if ((a & BOLD) && fg < 8) {
		/* bold is also "bright", as the colour sequences of the occam libraries assume */
		fg += 8;
	}
	if (a & INVERSE) {
		names.push(bg === COLOUR_DEFAULT ? 'rt-fi' : 'rt-f' + bg, fg === COLOUR_DEFAULT ? 'rt-bi' : 'rt-b' + fg);
	} else {
		if (fg !== COLOUR_DEFAULT) {
			names.push('rt-f' + fg);
		}
		if (bg !== COLOUR_DEFAULT) {
			names.push('rt-b' + bg);
		}
	}
	if (a & BOLD) {
		names.push('rt-bold');
	}
	if (a & DIM) {
		names.push('rt-dim');
	}
	if (a & BLINK) {
		names.push('rt-blink');
	}
	if (a & UNDERLINE) {
		names.push('rt-ul');
	}
	return names.join(' ');
}

/*
 *	Makes a terminal inside the element PARENT and returns its
 *	controls.  options: cols, rows (default 80 x 25; whole numbers, at
 *	least 2 x 1, as for resize ()), scrollback (lines),
 *	onData (function called with an array of bytes for each key or
 *	paste), onResize (function called with the columns and rows when
 *	resize () has changed them).  The keyboard is off at first: see
 *	setInputEnabled ().
 */
function create(parent, options = {}) {
	const doc = parent.ownerDocument;
	const view = doc.defaultView;
	const screen = new Screen(options.cols || 80, options.rows || 25, { scrollback: options.scrollback });
	const root = doc.createElement('div'), back = doc.createElement('div'), front = doc.createElement('div');
	const input = doc.createElement('textarea');
	const rowElements = [];
	const platform = (view.navigator.userAgentData && view.navigator.userAgentData.platform) || view.navigator.platform || '';
	const mac = /mac|iphone|ipad|ipod/i.test(platform);
	let cursorEnabled = false, inputEnabled = false, focused = false, frame = null, fallback = null, disposed = false;

	const term = {
		element: root,
		screen,
		/* called with an array of bytes for every key and every paste */
		onData: options.onData || null,
		/* called with the new size after resize () has changed it */
		onResize: options.onResize || null
	};

	//{{{  set-up
	if (!doc.getElementById(STYLE_ID)) {
		const style = doc.createElement('style');

		style.id = STYLE_ID;
		style.textContent = STYLE;
		doc.head.appendChild(style);
	}
	root.className = 'razor-term';
	root.setAttribute('role', 'group');
	root.setAttribute('aria-label', 'terminal');
	back.className = 'razor-term-back';
	front.className = 'razor-term-screen';
	front.setAttribute('aria-live', 'off');
	input.className = 'razor-term-input';
	input.setAttribute('aria-label', 'terminal input');
	input.setAttribute('autocapitalize', 'off');
	input.setAttribute('autocomplete', 'off');
	input.setAttribute('autocorrect', 'off');
	input.setAttribute('spellcheck', 'false');
	input.disabled = true;
	root.append(back, front, input);
	parent.appendChild(root);

	const layout = () => {
		/* the style sheet sizes the rows and the window from these */
		root.style.setProperty('--razor-term-cols', String(screen.cols));
		root.style.setProperty('--razor-term-rows', String(screen.rows));
		while (rowElements.length > screen.rows) {
			rowElements.pop().remove();
		}
		while (rowElements.length < screen.rows) {
			const row = doc.createElement('div');

			row.className = 'razor-term-row';
			front.appendChild(row);
			rowElements.push(row);
		}
	};
	//}}}
	//{{{  drawing
	const drawLine = (element, line, cursorX) => {
		const nodes = [];
		let x = 0;

		while (x < line.text.length) {
			const a = line.attr[x], isCursor = x === cursorX;
			let end = x + 1;

			while (!isCursor && end < line.text.length && line.attr[end] === a && end !== cursorX) {
				end++;
			}

			const text = line.text.slice(x, end).join(''), classes = attrClasses(a) + (isCursor ? ' razor-term-cursor' : '');

			if (classes === '') {
				nodes.push(doc.createTextNode(text));
			} else {
				const span = doc.createElement('span');

				span.className = classes.trim();
				span.textContent = text;
				nodes.push(span);
			}
			x = end;
		}
		element.replaceChildren(...nodes);
	};

	const draw = () => {
		const atBottom = root.scrollTop + root.clientHeight >= root.scrollHeight - 4;
		let changes;

		if (frame !== null) {
			view.cancelAnimationFrame(frame);
			frame = null;
		}
		if (fallback !== null) {
			view.clearTimeout(fallback);
			fallback = null;
		}
		if (disposed) {
			return;
		}
		changes = screen.takeChanges();
		if (changes.cleared) {
			/* the scrolled-off lines are drawn again from what the screen kept */
			back.replaceChildren();
			changes.pushed = screen.scrollback;
			changes.dropped = 0;
			layout();
			changes.lines = rowElements.map((e, y) => y);
		}
		for (let i = 0; i < changes.dropped && back.firstChild; i++) {
			back.firstChild.remove();
		}
		for (const line of changes.pushed) {
			const row = doc.createElement('div');

			row.className = 'razor-term-row';
			drawLine(row, line, -1);
			back.appendChild(row);
		}
		for (const y of changes.lines) {
			if (y < rowElements.length) {
				drawLine(rowElements[y], screen.lines[y], cursorEnabled && screen.cursorVisible && y === screen.y ? screen.x : -1);
			}
		}
		if (changes.bells > 0) {
			root.classList.add('razor-term-bell');
			view.setTimeout(() => root.classList.remove('razor-term-bell'), 120);
		}
		if (atBottom) {
			root.scrollTop = root.scrollHeight;
		}
		/* the invisible input field follows the cursor, so that an input method opens its window there */
		input.style.left = `calc(8px + ${screen.x}ch)`;
		input.style.top = `calc(6px + ${screen.scrollback.length + screen.y} * var(--razor-term-line))`;
	};

	/* draw before the next repaint; a hidden page gets no animation frames, so a timer stands by */
	const invalidate = () => {
		if (frame === null && !disposed) {
			frame = view.requestAnimationFrame(draw);
			fallback = view.setTimeout(draw, 250);
		}
	};
	//}}}
	//{{{  input
	const send = (bytes) => {
		if (bytes && bytes.length > 0 && typeof term.onData === 'function') {
			term.onData(bytes);
		}
	};

	const onKeyDown = (event) => {
		let bytes;

		if (event.key === 'PageUp' || event.key === 'PageDown') {
			/* these look at the lines that have scrolled away */
			root.scrollTop += (event.key === 'PageUp' ? -1 : 1) * Math.max(root.clientHeight - 36, 18);
			event.preventDefault();
			return;
		}
		if (!mac && event.ctrlKey && !event.altKey && (event.key === 'c' || event.key === 'C') && !view.getSelection().isCollapsed) {
			/* with text selected, Control-C is "copy" there */
			return;
		}
		bytes = keyBytes(event, { mac });
		if (bytes !== null) {
			/* a key the terminal takes does nothing else in the page (no scrolling, no leaving the field) */
			event.preventDefault();
			root.scrollTop = root.scrollHeight;
			send(bytes);
		}
	};
	/* text that did not come as key presses: an input method, a soft keyboard */
	const takeText = () => {
		if (input.value !== '') {
			const text = input.value;

			input.value = '';
			send(pasteBytes(text));
		}
	};
	const onInput = (event) => {
		if (!event.isComposing) {
			takeText();
		}
	};
	const onPaste = (event) => {
		const text = event.clipboardData ? event.clipboardData.getData('text') : '';

		event.preventDefault();
		send(pasteBytes(text));
	};
	const onFocus = () => {
		focused = true;
		root.classList.add('razor-term-focused');
	};
	const onBlur = () => {
		focused = false;
		root.classList.remove('razor-term-focused');
	};
	/* a click gives the keyboard to the terminal, unless it was the end of a selection */
	const onMouseUp = () => {
		if (view.getSelection().isCollapsed) {
			input.focus({ preventScroll: true });
		}
	};
	const listeners = [
		[input, 'keydown', onKeyDown], [input, 'input', onInput], [input, 'compositionend', takeText], [input, 'paste', onPaste],
		[input, 'focus', onFocus], [input, 'blur', onBlur], [root, 'mouseup', onMouseUp]
	];
	//}}}
	//{{{  controls
	/* (defined with their descriptors: two of them are read through a function) */
	Object.defineProperties(term, Object.getOwnPropertyDescriptors({
		/* output of the program: bytes or a string */
		write(data) {
			screen.write(data);
			invalidate();
		},
		/*
		 * the program has ended: nothing more will come, and whoever is
		 * told so next must find all of its output in the page
		 */
		finish() {
			screen.finish();
			draw();
		},
		resize(cols, rows) {
			const before = [screen.cols, screen.rows];

			screen.resize(cols, rows);
			invalidate();
			if ((screen.cols !== before[0] || screen.rows !== before[1]) && typeof term.onResize === 'function') {
				term.onResize(screen.cols, screen.rows);
			}
		},
		/* whether a cursor is drawn at all: only for a program that reads the keyboard */
		setCursorEnabled(on) {
			cursorEnabled = Boolean(on);
			screen.dirty.add(screen.y);
			invalidate();
		},
		/*
		 * The keyboard.  Until it is switched on the terminal listens
		 * to nothing and cannot take the focus, so a program that only
		 * prints leaves every key to the page.
		 */
		setInputEnabled(on) {
			on = Boolean(on);
			if (on === inputEnabled) {
				return;
			}
			inputEnabled = on;
			if (!on && doc.activeElement === input) {
				/* give the keyboard back at once: a field that is disabled while it has the focus keeps it until the page is next drawn */
				input.blur();
			}
			input.disabled = !on;
			for (const [target, type, fn] of listeners) {
				if (on) {
					target.addEventListener(type, fn);
				} else {
					target.removeEventListener(type, fn);
				}
			}
			if (!on) {
				onBlur();
			}
		},
		get inputEnabled() {
			return inputEnabled;
		},
		focus() {
			if (inputEnabled) {
				input.focus({ preventScroll: true });
			}
		},
		get focused() {
			return focused;
		},
		/* the text on the screen; all = with the lines that scrolled off */
		text(all = false) {
			return all ? screen.allText() : screen.text();
		},
		/* bring the page up to date now instead of at the next repaint */
		flush: draw,
		dispose() {
			disposed = true;
			draw();
			root.remove();
		}
	}));
	//}}}

	layout();
	screen.markAll();
	draw();
	return term;
}
//}}}

return { Screen, keyBytes, pasteBytes, create, PALETTE };

})();

export default RazorTerminal;
