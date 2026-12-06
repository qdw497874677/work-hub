export interface CanvasView {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
}

export interface CanvasPoint {
  readonly x: number;
  readonly y: number;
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
