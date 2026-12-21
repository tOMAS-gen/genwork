import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UploadAbortedError, uploadWorkFile } from "@/components/files/uploadFile";

/** Cada `PUT` consume una respuesta: el status HTTP, o un corte tras `sent` bytes. */
let outcomes: ({ status: number } | { sent: number })[] = [];
let puts = 0;

class FakeXhr {
  status = 0;
  responseText = "";
  upload: { onprogress?: (e: { loaded: number }) => void } = {};
  onload?: () => void;
  onerror?: () => void;
  onabort?: () => void;
  open() {}
  setRequestHeader() {}
  abort() {
    this.onabort?.();
  }
  send(file: { size: number }) {
    puts++;
    const outcome = outcomes.shift()!;
    queueMicrotask(() => {
      if ("status" in outcome) {
        this.upload.onprogress?.({ loaded: file.size });
        this.status = outcome.status;
        this.onload?.();
      } else {
        if (outcome.sent) this.upload.onprogress?.({ loaded: outcome.sent });
        this.onerror?.();
      }
    });
  }
}

const file = { name: "plano.pdf", size: 100, type: "application/pdf" } as File;
const fetchMock = vi.fn(async (url: string) =>
  url.endsWith("/session")
    ? new Response(JSON.stringify({ mode: "direct", uploadUrl: "https://up.example/s" }))
    : new Response(null, { status: 204 }),
);
const sessions = () => fetchMock.mock.calls.filter(([url]) => url.endsWith("/session")).length;

function upload(signal = new AbortController().signal) {
  const done = uploadWorkFile("w1", file, "", { onProgress: () => {}, signal });
  const settled = done.then(
    () => "ok",
    (err: Error) => err,
  );
  return settled;
}

beforeEach(() => {
  outcomes = [];
  puts = 0;
  fetchMock.mockClear();
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("uploadWorkFile — reintentos de la subida directa a Drive", () => {
  it("429, 5xx y corte a mitad: reintenta con sesión nueva y termina", async () => {
    outcomes = [{ status: 429 }, { status: 503 }, { sent: 40 }, { status: 200 }];
    const result = upload();
    await vi.runAllTimersAsync();

    expect(await result).toBe("ok");
    expect(puts).toBe(4);
    expect(sessions()).toBe(4);
  });

  it("si la red sigue caída al reintentar, espera y vuelve a probar", async () => {
    outcomes = [{ sent: 40 }, { sent: 0 }, { status: 200 }];
    fetchMock.mockImplementationOnce(fetchMock.getMockImplementation()!);
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const result = upload();
    await vi.runAllTimersAsync();

    expect(await result).toBe("ok");
    expect(puts).toBe(3);
    // Sin caer a la subida por genwork: la directa ya había arrancado.
    expect(fetchMock.mock.calls.some(([url]) => url.includes("upload-stream"))).toBe(false);
  });

  it("corta después de 3 reintentos", async () => {
    outcomes = [{ status: 500 }, { status: 500 }, { status: 500 }, { status: 500 }];
    const result = upload();
    await vi.runAllTimersAsync();

    expect(await result).toMatchObject({ message: "Google Drive rechazó la subida (HTTP 500)" });
    expect(puts).toBe(4);
  });

  it.each([
    ["un rechazo definitivo (403)", { status: 403 }],
    ["un corte con todo enviado (podría duplicar)", { sent: 100 }],
  ])("no reintenta %s", async (_caso, outcome) => {
    outcomes = [outcome];
    const result = upload();
    await vi.runAllTimersAsync();

    expect(await result).toBeInstanceOf(Error);
    expect(puts).toBe(1);
  });

  it("cancelar durante la espera corta los reintentos", async () => {
    outcomes = [{ status: 503 }, { status: 200 }];
    const controller = new AbortController();
    const result = upload(controller.signal);
    await vi.advanceTimersByTimeAsync(500);
    controller.abort();
    await vi.runAllTimersAsync();

    expect(await result).toBeInstanceOf(UploadAbortedError);
    expect(puts).toBe(1);
  });
});
