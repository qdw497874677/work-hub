const MAX_CAPTURE_BYTES = 20 * 1024 * 1024;
const MAX_RECORDING_MS = 30_000;
const STOP_TIMEOUT_MS = 5_000;
const MAX_CHUNKS = 4096;
const RECORDING_TYPES = [
  "video/mp4;codecs=avc1",
  "video/mp4;codecs=avc1.640028",
  "video/mp4;codecs=avc1.42e01e",
  "video/webm;codecs=vp9",
  "video/webm;codecs=vp8",
  "video/webm",
] as const;

function byteLimit(maxBytes: number): number {
  if (!Number.isFinite(maxBytes) || maxBytes < 1) throw new Error("Invalid capture byte limit.");
  return Math.min(Math.floor(maxBytes), MAX_CAPTURE_BYTES);
}

function recordingType(): string | undefined {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return undefined;
  }
  return RECORDING_TYPES.find((type) => MediaRecorder.isTypeSupported(type));
}

export function canRecordStreamCanvas(canvas: HTMLCanvasElement): boolean {
  return typeof canvas.captureStream === "function" && recordingType() !== undefined;
}

export async function captureStreamScreenshot(
  canvas: HTMLCanvasElement,
  maxBytes: number,
): Promise<File> {
  const limit = byteLimit(maxBytes);
  if (!canvas.width || !canvas.height) throw new Error("Cannot capture an empty canvas.");
  const blob = await new Promise<Blob | null>((resolve, reject) => {
    try {
      canvas.toBlob(resolve, "image/png");
    } catch (error) {
      reject(error);
    }
  });
  if (!blob || !blob.size) throw new Error("Could not capture the canvas image.");
  if (blob.size > limit) throw new Error("Canvas screenshot exceeds the capture byte limit.");
  return new File([blob], "screenshot.png", { type: "image/png" });
}

export function startStreamRecording(
  canvas: HTMLCanvasElement,
  maxBytes: number,
): { stop(): Promise<File>; cancel(): void; result: Promise<File> } {
  const limit = byteLimit(maxBytes);
  if (!canvas.width || !canvas.height) throw new Error("Cannot record an empty canvas.");
  const mimeType = recordingType();
  if (typeof canvas.captureStream !== "function" || !mimeType) {
    throw new Error("Canvas recording is unavailable.");
  }
  const stream = canvas.captureStream(30);
  let recorder: MediaRecorder;
  try {
    if (stream.getVideoTracks().length === 0) throw new Error("Canvas video track is unavailable.");
    recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 2_500_000 });
  } catch (error) {
    for (const track of stream.getTracks()) track.stop();
    throw error;
  }

  let resolveResult!: (file: File) => void;
  let rejectResult!: (error: unknown) => void;
  const result = new Promise<File>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  // Auto-stop, errors and cancellation can settle before the caller awaits the result.
  void result.catch(() => undefined);
  let chunks: Blob[] = [];
  let bytes = 0;
  let settled = false;
  let stopping = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;

  const cleanup = () => {
    clearTimeout(timer);
    clearTimeout(stopTimer);
    recorder.removeEventListener("dataavailable", onData);
    recorder.removeEventListener("stop", onStop);
    recorder.removeEventListener("error", onError);
    for (const track of stream.getTracks()) {
      track.removeEventListener("ended", onEnded);
      track.stop();
    }
    chunks = [];
  };
  const fail = (error: unknown) => {
    if (settled) return;
    settled = true;
    if (recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {
        // The recorder may have stopped concurrently.
      }
    }
    cleanup();
    rejectResult(error);
  };
  const onData = (event: BlobEvent) => {
    if (settled || !event.data.size) return;
    if (event.data.size > limit - bytes || chunks.length >= MAX_CHUNKS) {
      fail(new Error("Canvas recording exceeds the capture byte limit."));
      return;
    }
    bytes += event.data.size;
    chunks.push(event.data);
  };
  const onStop = () => {
    if (settled) return;
    const type = recorder.mimeType || chunks.find((chunk) => chunk.type)?.type;
    if (!bytes || !type || !/^(video\/mp4|video\/webm)(;|$)/i.test(type)) {
      fail(new Error("Canvas recording produced no supported video frames."));
      return;
    }
    const extension = type.toLowerCase().startsWith("video/mp4") ? "mp4" : "webm";
    const file = new File(chunks, `recording.${extension}`, { type });
    settled = true;
    cleanup();
    resolveResult(file);
  };
  const onError = () => fail(new Error("Canvas recording failed."));
  const onEnded = () => {
    if (!stopping) fail(new Error("Canvas video track ended."));
  };
  const stop = () => {
    if (settled || stopping) return result;
    stopping = true;
    clearTimeout(timer);
    stopTimer = setTimeout(
      () => fail(new Error("Canvas recording did not stop.")),
      STOP_TIMEOUT_MS,
    );
    try {
      if (recorder.state !== "inactive") recorder.stop();
      // An inactive recorder may already have queued its final data and stop events.
    } catch (error) {
      fail(error);
    }
    return result;
  };
  recorder.addEventListener("dataavailable", onData);
  recorder.addEventListener("stop", onStop);
  recorder.addEventListener("error", onError);
  for (const track of stream.getTracks()) track.addEventListener("ended", onEnded);
  try {
    recorder.start(1_000);
    timer = setTimeout(() => void stop(), MAX_RECORDING_MS);
  } catch (error) {
    fail(error);
    throw error;
  }
  return {
    stop,
    cancel: () => fail(new DOMException("Canvas recording was cancelled.", "AbortError")),
    result,
  };
}
