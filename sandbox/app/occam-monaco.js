// occam for the Monaco editor: colours, folds, brackets, and themes in the
// colours of the site.

const KEYWORDS = ('AFTER ALT AND ANY AT BITAND BITNOT BITOR BOOL BYTE CASE CHAN DATA ELSE FALSE FOR FROM FUNCTION IF INLINE INT INT16 INT32 INT64 IS MINUS ' +
	'MOSTNEG MOSTPOS NOT OF OR PACKED PAR PLACE PLACED PLUS PORT PRI PROC PROCESSOR PROTOCOL REAL32 REAL64 RECORD REM RESHAPES RESULT RETYPES ROUND SEQ SIZE ' +
	'SKIP STOP TIMER TIMES TRUE TRUNC TYPE VAL VALOF WHILE WORKSPACE VECSPACE ' +
	'BARRIER CLAIM DYNAMIC EXTENDS FORK FORKING MOBILE REC RECURSIVE SHARED SYNC INITIAL RESIGN ENROLL CLONE DEFINED BYTESIN OFFSETOF').split(' ');

export const OCCAM = 'occam';

export function registerOccam(monaco) {
	monaco.languages.register({ id: OCCAM, extensions: ['.occ', '.inc', '.module'], aliases: ['occam', 'occam-pi'] });
	monaco.languages.setLanguageConfiguration(OCCAM, {
		comments: { lineComment: '--' },
		brackets: [['(', ')'], ['[', ']']],
		autoClosingPairs: [{ open: '(', close: ')' }, { open: '[', close: ']' }, { open: '"', close: '"', notIn: ['string', 'comment'] }],
		surroundingPairs: [{ open: '(', close: ')' }, { open: '[', close: ']' }, { open: '"', close: '"' }],
		/* occam's structure is its indentation; the folds of the folding editors are marked in comments */
		folding: { offSide: true, markers: { start: /^\s*--\s*\{\{\{/, end: /^\s*--\s*\}\}\}/ } },
		/* a line that opens a process or a declaration body is followed by a deeper one */
		onEnterRules: [{
			beforeText: /^\s*(?:(?:PRI\s+)?(?:SEQ|PAR|ALT|IF)\b.*|WHILE\b.*|CASE\b.*|VALOF\s*|.*\?\s*CASE\s*|(?:INLINE\s+|REC\s+|RECURSIVE\s+)?PROC\b.*|.*\bFUNCTION\b(?!.*\bIS\b).*|(?:DATA\s+TYPE|PROTOCOL)\b(?!.*\bIS\b).*|(?:PACKED\s+)?RECORD\s*)$/,
			action: { indentAction: monaco.languages.IndentAction.Indent }
		}],
		wordPattern: /[A-Za-z][A-Za-z0-9.]*|#[0-9A-F]+|\d+(?:\.\d+)?/
	});
	monaco.languages.setMonarchTokensProvider(OCCAM, {
		keywords: KEYWORDS,
		tokenizer: {
			root: [
				[/--\s*\{\{\{.*$/, 'fold'],
				[/--\s*\}\}\}.*$/, 'fold'],
				[/--.*$/, 'comment'],
				[/"/, 'string', '@string'],
				[/'(?:[^'*]|\*(?:#[0-9A-Fa-f]{2}|.))'/, 'string'],
				[/#[0-9A-F]+\b/, 'number'],
				[/#[A-Z]+\b/, 'directive'],
				[/\d+\.\d+(?:E[+-]?\d+)?/, 'number'],
				[/\d+/, 'number'],
				[/[A-Za-z][A-Za-z0-9.]*/, { cases: { '@keywords': 'keyword', '@default': 'identifier' } }],
				[/:=|!|\?/, 'operator'],
				[/[()[\]]/, '@brackets']
			],
			string: [
				[/\*(?:#[0-9A-Fa-f]{2}|.)/, 'string.escape'],
				[/[^"*]+/, 'string'],
				[/"/, 'string', '@pop'],
				[/\*$/, 'string']
			]
		}
	});
}

/* the themes take the colours that the stylesheet of the site has set for the page as it is now */
export function defineThemes(monaco) {
	const css = getComputedStyle(document.documentElement);
	const hex = (name) => {
		const probe = document.createElement('span');

		probe.style.color = css.getPropertyValue(name).trim();
		document.body.append(probe);

		const m = getComputedStyle(probe).color.match(/[\d.]+/g) || [0, 0, 0];

		probe.remove();
		return m.slice(0, 3).map((v) => Math.round(Number(v)).toString(16).padStart(2, '0')).join('');
	};
	const dark = css.colorScheme.includes('dark');
	const name = dark ? 'occam-dark' : 'occam-light';

	monaco.editor.defineTheme(name, {
		base: dark ? 'vs-dark' : 'vs', inherit: true,
		rules: [
			{ token: 'keyword', foreground: hex('--kw'), fontStyle: 'bold' },
			{ token: 'comment', foreground: hex('--com'), fontStyle: 'italic' },
			{ token: 'fold', foreground: hex('--fold') },
			{ token: 'string', foreground: hex('--str') },
			{ token: 'string.escape', foreground: hex('--str'), fontStyle: 'bold' },
			{ token: 'number', foreground: hex('--num') },
			{ token: 'directive', foreground: hex('--accent') },
			{ token: 'operator', foreground: hex('--chan'), fontStyle: 'bold' }
		],
		colors: {
			'editor.background': '#' + hex('--code-bg'), 'editor.foreground': '#' + hex('--code-ink'),
			'editorLineNumber.foreground': '#' + hex('--rule-strong'), 'editorLineNumber.activeForeground': '#' + hex('--muted'),
			'editorCursor.foreground': '#' + hex('--accent'), 'editorIndentGuide.background1': '#' + hex('--rule'),
			'editor.lineHighlightBackground': '#' + hex('--paper-2'), 'editorGutter.foldingControlForeground': '#' + hex('--fold')
		}
	});
	return name;
}
