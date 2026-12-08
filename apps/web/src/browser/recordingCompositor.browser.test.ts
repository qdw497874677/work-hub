import { describe, expect, it, vi } from "vite-plus/test";

import { fakeTimers } from "../../test/render";
import { createRecordingCompositor } from "./recordingCompositor";
import {
  canRecordStreamCanvas,
  captureStreamScreenshot,
  startStreamRecording,
} from "./streamCapture";

const paintSource = (canvas: HTMLCanvasElement, color: string) => {
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Source canvas is unavailable.");
  context.fillStyle = color;
  context.fillRect(0, 0, canvas.width, canvas.height);
};

const samplePixel = (video: HTMLVideoElement, x: number, y: number) => {
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("Sample canvas is unavailable.");
  context.drawImage(video, 0, 0);
  return Array.from(context.getImageData(x, y, 1, 1).data.slice(0, 3));
};

describe("recording compositor", () => {
  it("keeps the starting size and letterboxes a resized source", async () => {
    const source = document.createElement("canvas");
    source.width = 320;
    source.height = 180;
    paintSource(source, "#f00");
    const sourceStream = source.captureStream(30);
    const compositor = await createRecordingCompositor(
      sourceStream,
      { showKeyPresses: false, showMousePresses: false, frameRate: 30 },
      () => () => {},
    );
    const output = document.createElement("video");
    output.muted = true;
    output.srcObject = compositor.stream;
    try {
      await output.play();
      await vi.waitFor(() => {
        expect([output.videoWidth, output.videoHeight]).toEqual([320, 180]);
        expect(samplePixel(output, 160, 90)).toEqual([255, 0, 0]);
      });

      source.width = 90;
      source.height = 160;
      paintSource(source, "#0f0");

      await vi.waitFor(() => {
        paintSource(source, "#0f0");
        expect(samplePixel(output, 160, 90)).toEqual([0, 255, 0]);
      });
      expect([output.videoWidth, output.videoHeight]).toEqual([320, 180]);
      expect(samplePixel(output, 10, 90)).toEqual([0, 0, 0]);
    } finally {
      output.srcObject = null;
      compositor.dispose();
      for (const track of sourceStream.getTracks()) track.stop();
    }
  });
});

describe("stream capture", () => {
  it("captures canvas pixels and bounds recording data and lifetime", async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 40;
    canvas.height = 20;
    paintSource(canvas, "#f00");
    const screenshot = await captureStreamScreenshot(canvas, 100_000);
    expect(screenshot.type).toBe("image/png");
    expect(screenshot.size).toBeGreaterThan(0);
    await expect(captureStreamScreenshot(canvas, 1)).rejects.toThrow("byte limit");

    class FakeRecorder extends EventTarget {
      static isTypeSupported(type: string) {
        return type === "video/webm";
      }
      state: RecordingState = "inactive";
      mimeType = "video/webm";
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        this.dispatchEvent(new BlobEvent("dataavailable", { data: new Blob(["video"]) }));
        this.dispatchEvent(new Event("stop"));
      }
    }

    vi.stubGlobal("MediaRecorder", FakeRecorder);
    using _timers = fakeTimers();
    const stream = canvas.captureStream();
    using capture = vi.spyOn(canvas, "captureStream").mockReturnValue(stream);
    try {
      expect(canRecordStreamCanvas(canvas)).toBe(true);
      const recording = startStreamRecording(canvas, 100);
      vi.advanceTimersByTime(30_000);
      const video = await recording.result;
      expect(video.type).toBe("video/webm");
      expect(video.size).toBe(5);
      expect(stream.getTracks()[0]?.readyState).toBe("ended");

      const oversizedStream = document.createElement("canvas").captureStream();
      capture.mockReturnValue(oversizedStream);
      const oversized = startStreamRecording(canvas, 1);
      await expect(oversized.stop()).rejects.toThrow("byte limit");
      expect(oversizedStream.getTracks()[0]?.readyState).toBe("ended");

      const cancelledStream = document.createElement("canvas").captureStream();
      capture.mockReturnValue(cancelledStream);
      const cancelled = startStreamRecording(canvas, 100);
      cancelled.cancel();
      await expect(cancelled.result).rejects.toMatchObject({ name: "AbortError" });
      expect(cancelledStream.getTracks()[0]?.readyState).toBe("ended");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
