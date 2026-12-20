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

## Examples, and links to them

`examples/index.json` lists the examples, in the order of the Examples menu.
Each has a folder of the same `name` with its `files`, the `main` file that Run
starts from, a `title` and a line `about` it for the menu, and the `group` it
is listed under.  A terminal is 80 columns by 25 lines, so a program for a
larger screen is not a good example (Razor's `bomberman.occ` needs 26 lines).

A link can ask for an example:

    playground.html#example=NAME        opens it
    playground.html#example=NAME&run    opens it and runs it

An example that the visitor already has is opened as they left it, with their
changes.  On the other pages of the site, a listing gets a "run" button that
is such a link when it names an example:

    <pre class="occam" data-run="NAME">

The listing is the example, or a part of it: the example is always a complete
program.  The site's build fails when a page names an example that is not in
the index.

## Building the toolchain

Needs the wasi-sdk and a built and installed Razor for wasm32 (its
`docs/wasm.md`, section 2):

    WASI_SDK_PATH=/path/to/wasi-sdk ./build-toolchain.sh RAZOR_SOURCE RAZOR_WASM_BUILD RAZOR_WASM_PREFIX

## Testing

    npm install
    npm test                  # under node: the toolchain (test/node.mjs), then every example (test/examples.mjs)
    node test/browser.mjs     # the toolchain in a page, in the three browser engines (npx playwright install, once)
    node test/site.mjs        # the sandbox page of the built site (run `npm run build` in the site first)
    node test/corpus.mjs DIR  # build every program of a directory of examples

`test/examples.mjs` builds every example and runs those that only need a
terminal; what each should print is in its `RUNS` table.  GitHub runs all of
these for every push (`../.github/workflows/deploy.yml`), and deploys `main`
only when they pass.

The site's build (`../build.mjs`) copies `app/`, `driver/`, `examples/`, `toolchain/`, the editor and the C
compiler (from `node_modules`) into `dist/sandbox/` when they are present.
