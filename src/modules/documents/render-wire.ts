import type { DocumentRenderInput } from "./render";

// The render input as it crosses into a render process (./render-process, ./render-child): JSON,
// with the logo's bytes as base64. Its own module so the child imports nothing that reads the app's
// configuration: it runs with an empty environment.

export type WireRenderInput = Omit<DocumentRenderInput, "logo"> & {
  logo: { data: string; format: "png" | "jpg" } | null;
};

export function toWire(input: DocumentRenderInput): WireRenderInput {
  const { logo, ...rest } = input;
  return {
    ...rest,
    logo: logo
      ? { data: logo.data.toString("base64"), format: logo.format }
      : null,
  };
}

export function fromWire(wire: WireRenderInput): DocumentRenderInput {
  const { logo, ...rest } = wire;
  return {
    ...rest,
    logo: logo
      ? { data: Buffer.from(logo.data, "base64"), format: logo.format }
      : null,
  };
}
