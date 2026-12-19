occam sandbox environment 
========================= 
I want to create a live in-browser occam developer sandbox for the
occamlang.org website.  This should consist of the razor compiler suite ~/razor
(the wasm branch), which has been recently updated to compile WASM  executables
to be runnable from an in-browser environment based around a browser-based
editor like VSCode.  The code editor should support occam syntax highlighting
and code folding using the `{{{` `}}}` fold delineators.  It should be possible
to create files, invoke the razor toolchain against them and run the resulting
output files, all in-browser using simple buttons/menus where possible.  You
might benefit from using a wasm POSIX like hosting environment like Kandelo but
the implementation details are up to you.  Ideally both console I/O (stdin,
stdout, stderr) would all work through a terminal-like component, but
additionally I would like an easy to use canvas component that learners can
relatively easily access.  It should be possible to save/load files locally
within the bounds of the browser security model.  It should remember previous
use when revisiting.  

It should contain a number of sample programs and include access to the razor
samples that will work in the new enviornment.  I want
the whole chain to run in-browser ideally, so I razor needs to itself be
compiled to wasm, including the driver scripts, tranx86, occ21, etc.  

# Future phases to keep in mind
As an extension to the project, it would be interesting to have tools to 
show/browse occam programs as process diagrams.  There's always been scope
for an occam code editor that allowed nested process diagrams showing channels
connecting them, etc.

A futher idea is to expand beyond terminal I/O and a raster canvas to allow
in-browser hook-up of occam processes to HTML elements and generate hooked up
skeleton event handlers in a similar way to visual basic.  There would need to 
be a way to inject CSS and custom HTML into the process.


