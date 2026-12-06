export interface CanvasView {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
}

export interface CanvasPoint {
  readonly x: number;
  readonly y: number;
}

export interface CanvasRect extends CanvasPoint {
  readonly width: number;
  readonly height: number;
}

export type CanvasDirection = "up" | "down" | "left" | "right";

/** The nearest item in `direction` from `fromId`, by centre distance with sideways drift penalized. */
export function nextCanvasRect(
  rects: ReadonlyMap<string, CanvasRect>,
  fromId: string,
  direction: CanvasDirection,
): string | null {
  const from = rects.get(fromId);
  if (!from) return null;
  const horizontal = direction === "left" || direction === "right";
  const sign = direction === "left" || direction === "up" ? -1 : 1;
  const center = (rect: CanvasRect) => ({
    x: rect.x + rect.width / 2,
    y: rect.y + rect.height / 2,
  });
  const origin = center(from);
  let best: { readonly id: string; readonly score: number } | null = null;
  for (const [id, rect] of rects) {
    if (id === fromId) continue;
    const point = center(rect);
    const along = sign * (horizontal ? point.x - origin.x : point.y - origin.y);
    const across = Math.abs(horizontal ? point.y - origin.y : point.x - origin.x);
    if (along < 1) continue;
    const score = along + across * 2;
    if (best === null || score < best.score) best = { id, score };
  }
  return best?.id ?? null;
}

const CANVAS_MIN_SCALE = 0.3;
const CANVAS_MAX_SCALE = 2;
/** A small setup is enlarged to fill the canvas, but not until the content looks like a poster. */
export const CANVAS_FIT_MAX_SCALE = 1.15;

/** The margin the fit leaves around the content: a narrow canvas spends less of itself on it. */
export const canvasFitPadding = (canvasWidth: number) => (canvasWidth < 720 ? 16 : 28);

export const canvasFitScale = (available: number, extent: number, padding: number) =>
  Math.max(0.01, (available - padding * 2) / Math.max(1, extent));

/** Centers the whole content in the viewport at the largest scale that shows all of it. */
export function fitCanvasView(
  layout: { readonly width: number; readonly height: number },
  viewport: { readonly width: number; readonly height: number },
): CanvasView {
  const padding = canvasFitPadding(viewport.width);
  const scale = Math.min(
    CANVAS_FIT_MAX_SCALE,
    canvasFitScale(viewport.width, layout.width, padding),
    canvasFitScale(viewport.height, layout.height, padding),
  );
  return {
    scale,
    x: (viewport.width - layout.width * scale) / 2,
    y: (viewport.height - layout.height * scale) / 2,
  };
}

/** Zooms by `factor`, keeping the content point under `anchor` where it is. */
export function zoomCanvasView(
  view: CanvasView,
  factor: number,
  anchor: CanvasPoint,
  fitScale = view.scale,
): CanvasView {
  // A fit of very large content sits below the manual minimum: zooming out stops at the fit
  // instead of jumping up, and can return to it after zooming in.
  const floor = Math.min(CANVAS_MIN_SCALE, fitScale, view.scale);
  const scale = Math.max(floor, Math.min(CANVAS_MAX_SCALE, view.scale * factor));
  const ratio = scale / view.scale;
  return {
    scale,
    x: anchor.x - (anchor.x - view.x) * ratio,
    y: anchor.y - (anchor.y - view.y) * ratio,
  };
}
