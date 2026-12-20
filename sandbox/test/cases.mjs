// The programs that every host of the toolchain is tested with.

export const CASES = [
	{ name: 'hello', main: 'hello_world.occ', stdout: 'Hello World\r\n', libraries: ['course'] },
	{ name: 'commstime', main: 'commstime.occ', input: 'y', endless: 5000, stdout: /Commstime in occam[\s\S]*Last value received = \d+[\s\S]*Time per loop = \d+ nanosecs/ },
	{ name: 'maths', main: 'maths.occ', stdout: '1414214\n' },
	{ name: 'twofiles', dir: 'twofiles', main: 'main.occ', stdout: 'hello from two files!\n'.repeat(3) },
	{ name: 'nested', dir: 'nested', main: 'main.occ', stdout: 'hello, nested\n42\n' },
	{ name: 'broken', main: 'broken.occ', fails: { file: 'broken.occ', line: 5, message: /./ } },
	{ name: 'cycle', dir: 'cycle', main: 'a.occ', fails: { message: /uses itself/ } },
	{ name: 'missing', main: 'nothere.occ', dir: 'cycle', fails: { message: /not a file of the project/ } },
	{ name: 'unlinked', main: 'unlinked.occ', fails: { message: /could not be linked: undefined symbol: \S*no_such_function/ } },
	{ name: 'runaway', main: 'runaway.occ', status: 70, stderr: /out of memory/, options: { maxMemory: 64 } }
];
