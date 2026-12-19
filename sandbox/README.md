# The occam sandbox toolchain

The Razor compiler chain as WebAssembly, driven from JavaScript, so that occam
programs are compiled in the browser with no server:

    project files → occ21.wasm → tranx86.wasm (writes C) → clang (wasm) → PROGRAM.wasm

| Path | What |
|---|---|
| `driver/wasi.js` | a small WASI host over an in-memory file system, which the tools run in |
| `driver/razor.js` | the driver: dependency order of a multi-file project, the tool commands, diagnostics |
| `driver/cc-yowasp.js` | the C compiler (YoWASP's Clang/LLD); the one part meant to be replaced |
| `driver/worker.js`, `driver/client.js` | the toolchain in a worker, and what a page calls |
| `app/` | the sandbox page (`src/pages/playground.html`): files, the Monaco editor with its occam mode, running a program in a frame of its own |
| `examples/` | the programs of the Examples menu (`index.json` lists them) |
| `build-toolchain.sh` | builds `toolchain/` (committed, so the site's deploy job needs no wasi-sdk) from a Razor checkout |
| `test/` | the tests: under node, and in Chromium, Firefox and WebKit |

## Multi-file projects

The main file is compiled last.  A file that another names with `#USE "name"`
is compiled by itself, first; a file named with `#INCLUDE` is part of the file
that includes it.  Names are looked up beside the file that names them, then
from the top of the project, then in the library.  A file of the project hides
a library file of the same name (a project's own `consts.inc` hides the one
that `course.module` includes).

## Building the toolchain

Needs the wasi-sdk and a built and installed `wasm32-port` Razor (its
`docs/wasm.md`, section 2):

    WASI_SDK_PATH=/path/to/wasi-sdk ./build-toolchain.sh RAZOR_SOURCE RAZOR_WASM_BUILD RAZOR_WASM_PREFIX

## Testing

    npm install
    npm test                  # under node
    node test/browser.mjs     # in the three browser engines (npx playwright install, once)
    node test/corpus.mjs DIR  # build every program of a directory of examples
    node test/site.mjs        # the sandbox page of the built site (run `npm run build` in the site first)

The site's build (`../build.mjs`) copies `app/`, `driver/`, `examples/`, `toolchain/`, the editor and the C
compiler (from `node_modules`) into `dist/sandbox/` when they are present.
