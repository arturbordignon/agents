// The process a large document renders in, spawned per render by `renderDocument`
// (./render-process). It reads the render input as JSON on stdin, renders it with the same function
// the in-process path calls, and answers on stdout with the PDF's bytes and nothing else, so whatever
// a library logs is sent to stderr first.
import { renderDocumentPdf } from "./render";
import { fromWire, type WireRenderInput } from "./render-wire";

console.log = console.error;
console.info = console.error;
console.debug = console.error;

const wire = JSON.parse(await Bun.stdin.text()) as WireRenderInput;
const pdf = await renderDocumentPdf(fromWire(wire));
await Bun.write(Bun.stdout, pdf);
process.exit(0);
