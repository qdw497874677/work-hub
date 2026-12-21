// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- CDP callbacks and annotation timestamps run outside Effect.
import { PreviewAnnotationPayloadSchema, type PreviewAnnotationPayload } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type { CDPSession } from "playwright-core";
import * as NodeCrypto from "node:crypto";

const isAnnotation = Schema.is(PreviewAnnotationPayloadSchema);

// Never inspect frame documents, field values, attributes, or page-provided script objects.
const describe = `(x, y) => {
  if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return null;
  const element = document.elementFromPoint(x, y);
  if (!element) return null;
  const rect = element.getBoundingClientRect();
  const tagName = element.localName;
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(tagName)) return null;
  const parts = [];
  let node = element;
  for (let depth = 0; node && depth < 8; depth++, node = node.parentElement) {
    let index = 1;
    let visited = 0;
    for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
      if (++visited > 256) return null;
      if (sibling.localName === node.localName) index++;
    }
    parts.unshift(node.localName + ':nth-of-type(' + index + ')');
  }
  return {
    tagName,
    selector: node ? null : parts.join(' > ').slice(0, 512),
    rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    title: document.title.slice(0, 512),
  };
}`;

export async function pickElement(
  session: CDPSession,
  input: { readonly x: number; readonly y: number; readonly pageUrl: string },
): Promise<PreviewAnnotationPayload | null> {
  const { frameTree } = await session.send("Page.getFrameTree");
  const { executionContextId } = await session.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "t3-preview-pick",
  });
  const { result, exceptionDetails } = await session.send("Runtime.evaluate", {
    contextId: executionContextId,
    expression: `(${describe})(${input.x}, ${input.y})`,
    returnByValue: true,
  });
  if (exceptionDetails || typeof result.value !== "object" || result.value === null) return null;
  const value = result.value as Record<string, unknown>;
  if (
    typeof value.tagName !== "string" ||
    !/^[a-z][a-z0-9-]{0,63}$/.test(value.tagName) ||
    !(
      value.selector === null ||
      (typeof value.selector === "string" && value.selector.length <= 512)
    ) ||
    typeof value.title !== "string" ||
    value.title.length > 512 ||
    typeof value.rect !== "object" ||
    value.rect === null
  )
    return null;
  const rect = value.rect as Record<string, unknown>;
  if (
    ![rect.x, rect.y, rect.width, rect.height].every(
      (n) => typeof n === "number" && Number.isFinite(n),
    )
  )
    return null;
  const now = new Date().toISOString();
  const id = NodeCrypto.randomUUID();
  const frame = value.tagName === "iframe" || value.tagName === "frame";
  const annotation = {
    id,
    pageUrl: input.pageUrl,
    pageTitle: value.title || null,
    comment: "",
    elements: [
      {
        id,
        rect,
        element: {
          pageUrl: input.pageUrl,
          pageTitle: value.title || null,
          tagName: value.tagName,
          selector: value.selector,
          htmlPreview: frame ? `${value.tagName} (frame content unavailable)` : value.tagName,
          componentName: null,
          source: null,
          stack: [],
          styles: "",
          pickedAt: now,
        },
      },
    ],
    regions: [],
    strokes: [],
    styleChanges: [],
    screenshot: null,
    createdAt: now,
  };
  return isAnnotation(annotation) ? annotation : null;
}
