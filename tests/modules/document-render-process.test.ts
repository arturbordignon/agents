import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractText } from "unpdf";
import {
  type DocumentRenderInput,
  renderDocumentPdf,
} from "@/modules/documents/render";
import {
  OFF_LOOP_MIN_LINE_ITEMS,
  renderDocument,
} from "@/modules/documents/render-process";
import { fromWire, toWire } from "@/modules/documents/render-wire";
import { sampleValues } from "@/modules/documents/sample";
import { documentStarter } from "@/modules/documents/starters";
import {
  type LineItemValue,
  parseTemplateContent,
} from "@/modules/documents/validate";

// A render holds the event loop for as long as it takes, and that grows with the line items. A
// document with many of them renders in a child process, a small one stays in this one (a child's
// cold start costs more than its render), and both go through the same function, so the PDF says the
// same thing whichever path drew it.

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function quote(lineItems: number): DocumentRenderInput {
  const starter = documentStarter("quote", "pt-BR");
  if (!starter) throw new Error("no quote starter");
  const parsed = parseTemplateContent(starter.blocks, starter.fields, {});
  if (!parsed.ok) throw new Error(parsed.reason);
  const sample = sampleValues(
    parsed.content.fields,
    new Date("2026-09-05T12:00:00Z"),
  );
  const [first] = sample.itens as LineItemValue[];
  if (!first) throw new Error("the sample has no line item");
  return {
    blocks: parsed.content.blocks,
    fields: parsed.content.fields,
    style: starter.style,
    values: {
      ...sample,
      itens: Array.from({ length: lineItems }, (_, i) => ({
        ...first,
        description: `Serviço ${i + 1}`,
      })),
    },
    company: {
      name: "Ateliê São João",
      document: "",
      address: "",
      phone: "",
      email: "",
      website: "",
      logoKey: null,
      logoVersion: 0,
    },
    meta: { number: "ORC-0001", date: "05/09/2026", title: "Orçamento" },
  };
}

// Counts the processes started, and starts each one for real.
function countingSpawn() {
  const calls: Array<{ cmd: string[]; env?: Record<string, string> }> = [];
  const spawn = ((opts: { cmd: string[]; env?: Record<string, string> }) => {
    calls.push(opts);
    return Bun.spawn(opts as never);
  }) as unknown as typeof Bun.spawn;
  return { calls, spawn };
}

const text = async (pdf: Buffer) =>
  (await extractText(new Uint8Array(pdf), { mergePages: true })).text;

let scratch: string | null = null;
async function childScript(source: string): Promise<string> {
  scratch ??= await mkdtemp(join(tmpdir(), "render-child-"));
  const path = join(scratch, `${crypto.randomUUID()}.ts`);
  await Bun.write(path, source);
  return path;
}
afterAll(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

describe("where a document renders", () => {
  test("a document under the line-item mark renders here, with no process started", async () => {
    const { calls, spawn } = countingSpawn();
    const pdf = await renderDocument(quote(OFF_LOOP_MIN_LINE_ITEMS - 1), {
      spawn,
    });
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(calls).toHaveLength(0);
  });

  test("one at the mark renders in a child, and says what the in-process render says", async () => {
    const input = quote(OFF_LOOP_MIN_LINE_ITEMS);
    const { calls, spawn } = countingSpawn();
    const viaChild = await renderDocument(input, { spawn });
    expect(calls).toHaveLength(1);
    expect(viaChild.subarray(0, 5).toString()).toBe("%PDF-");
    const drawn = await text(viaChild);
    expect(drawn).toBe(await text(await renderDocumentPdf(input)));
    expect(drawn).toContain(`Serviço ${OFF_LOOP_MIN_LINE_ITEMS}`);
  });

  test("the child is started with no environment and without the .env file", async () => {
    const { calls, spawn } = countingSpawn();
    await renderDocument(quote(2), { spawn, minLineItems: 1 });
    expect(calls[0]?.env).toEqual({});
    expect(calls[0]?.cmd?.[1]).toBe("--no-env-file");
  });

  test("the logo crosses into the child as the same bytes", async () => {
    const input = {
      ...quote(2),
      logo: { data: PNG_1X1, format: "png" as const },
    };
    const wire = JSON.parse(JSON.stringify(toWire(input)));
    expect(fromWire(wire).logo?.data.equals(PNG_1X1)).toBe(true);
    const pdf = await renderDocument(input, { minLineItems: 1 });
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  });

  test("a child that never answers is killed at the timeout", async () => {
    const script = await childScript("await new Promise(() => {});\n");
    await expect(
      renderDocument(quote(2), {
        minLineItems: 1,
        childScript: script,
        timeoutMs: 300,
      }),
    ).rejects.toThrow("did not finish within 300 ms");
  });

  test("a child that fails says why, in its own words", async () => {
    const script = await childScript(
      'throw new Error("the renderer refused this block");\n',
    );
    await expect(
      renderDocument(quote(2), { minLineItems: 1, childScript: script }),
    ).rejects.toThrow("the renderer refused this block");
  });

  test("a child that answers something other than a PDF is a failure", async () => {
    const script = await childScript('await Bun.write(Bun.stdout, "ok");\n');
    await expect(
      renderDocument(quote(2), { minLineItems: 1, childScript: script }),
    ).rejects.toThrow("without a PDF");
  });

  test("a process that cannot start leaves the render here", async () => {
    const spawn = (() => {
      throw new Error("EAGAIN");
    }) as unknown as typeof Bun.spawn;
    const pdf = await renderDocument(quote(2), { minLineItems: 1, spawn });
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  });
});
