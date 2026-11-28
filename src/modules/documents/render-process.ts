import { fileURLToPath } from "node:url";
import logger from "@/api/lib/logger";
import { type DocumentRenderInput, renderDocumentPdf } from "./render";
import { toWire } from "./render-wire";

// WHERE A DOCUMENT RENDERS. `renderDocumentPdf` is synchronous CPU for most of its run (layout and
// PDF serialization), so on the event loop it holds webhooks, health checks and other tenants' turns
// for the whole render, and that grows with the line items. A child process takes the render off the
// loop but adds 300 to 370 ms to its caller (a cold start of the renderer), whatever the size, so it
// only pays where the hold would be the longer wait for everyone else: large documents render in a
// child, small ones here. Both run the same function, so where a document rendered never shows in
// what it says. Same shape as the media converter (../vision/convert): one process per render,
// `--no-env-file`, a timeout that kills it. The measurements behind the mark: docs/documents.md.

// At this many line items or more the render goes to a child. Below it the loop is held for about
// one long task (about 60 ms at 25 items on a dev machine); above it the hold grows to 100 ms at 50
// and to between 200 and 380 ms at `MAX_LINE_ITEMS`, where the child holds it for about 10.
export const OFF_LOOP_MIN_LINE_ITEMS = 25;

// The backstop for a child that never answers: far past any render the line-item cap admits, on a
// loaded host too. What it bounds is a wedged render holding its caller, and the gate behind it.
export const RENDER_TIMEOUT_MS = 30_000;

const CHILD_SCRIPT = fileURLToPath(
  new URL("./render-child.ts", import.meta.url),
);

function lineItemCount(input: DocumentRenderInput): number {
  let count = 0;
  for (const field of input.fields) {
    if (field.type !== "lineItems") continue;
    const items = input.values[field.name];
    if (Array.isArray(items)) count += items.length;
  }
  return count;
}

export type RenderOptions = {
  // Overridable so a test renders through the child without building a document that large.
  readonly minLineItems?: number;
  readonly timeoutMs?: number;
  // A test points this at a child that crashes or never answers.
  readonly childScript?: string;
  // A test watches the spawn through this.
  readonly spawn?: typeof Bun.spawn;
};

export function renderDocument(
  input: DocumentRenderInput,
  opts: RenderOptions = {},
): Promise<Buffer> {
  const { minLineItems = OFF_LOOP_MIN_LINE_ITEMS, ...child } = opts;
  if (lineItemCount(input) < minLineItems) return renderDocumentPdf(input);
  return serialized(() => inChild(input, child));
}

// ONE RENDER PROCESS AT A TIME, process-wide: each holds the renderer's heap, and an agent issuing
// documents while an operator previews a large quote would otherwise hold several at once.
let gate: Promise<unknown> = Promise.resolve();

function serialized<T>(run: () => Promise<T>): Promise<T> {
  // Chained on BOTH settle paths, so one render throwing does not wedge the queue.
  const next = gate.then(run, run);
  gate = next.catch(() => undefined);
  return next;
}

async function inChild(
  input: DocumentRenderInput,
  opts: Omit<RenderOptions, "minLineItems">,
): Promise<Buffer> {
  const {
    timeoutMs = RENDER_TIMEOUT_MS,
    childScript = CHILD_SCRIPT,
    spawn = Bun.spawn,
  } = opts;
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = spawn({
      // NOTE: --no-env-file and an empty env: Bun loads the `.env` of the working directory into a
      // child whatever `env` it was given, that file holds the app's secrets, and the renderer reads
      // no environment at all.
      cmd: [process.execPath, "--no-env-file", childScript],
      stdin: new TextEncoder().encode(JSON.stringify(toWire(input))),
      stdout: "pipe",
      stderr: "pipe",
      env: {},
    });
  } catch (err) {
    // NOTE: a process that cannot start is no reason to fail the document: rendering here is what
    // every render did before, and it still produces the same bytes.
    logger.warn(
      "document render: the render process did not start (%s), rendering in process",
      err instanceof Error ? err.message : String(err),
    );
    return renderDocumentPdf(input);
  }
  let timedOut = false;
  const killer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, timeoutMs);
  try {
    const [out, err, code] = await Promise.all([
      new Response(child.stdout as ReadableStream).arrayBuffer(),
      new Response(child.stderr as ReadableStream).text(),
      child.exited,
    ]);
    if (timedOut)
      throw new Error(`document render: did not finish within ${timeoutMs} ms`);
    const pdf = Buffer.from(out);
    if (code !== 0 || pdf.subarray(0, 5).toString("latin1") !== "%PDF-")
      throw new Error(
        `document render: the render process exited (${code}) without a PDF${lastError(err)}`,
      );
    return pdf;
  } finally {
    clearTimeout(killer);
  }
}

// The line of the child's stderr that says what went wrong: Bun's own `error:` line for an uncaught
// throw, else the last line written.
function lastError(stderr: string): string {
  const lines = stderr
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const line = lines.find((l) => l.startsWith("error:")) ?? lines.at(-1);
  return line ? `: ${line}` : "";
}
