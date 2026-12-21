import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UploadAbortedError, uploadWorkFile } from "@/components/files/uploadFile";

/** Cada `PUT` consume una respuesta: el status HTTP, o un corte tras `sent` bytes. */
let outcomes: ({ status: number } | { sent: number })[] = [];
let puts = 0;
// Status de cada consulta de estado a la sesión; 0 = sin red.
let states: number[] = [];
let queries: string[] = [];
let urls: string[] = [];

class FakeXhr {
  status = 0;
  responseText = "";
  upload: { onprogress?: (e: { loaded: number }) => void } = {};
  onload?: () => void;
  onerror?: () => void;
  onabort?: () => void;
  open(_method: string, url: string) {
    urls.push(url);
  }
  private range?: string;
  setRequestHeader(name: string, value: string) {
    if (name === "Content-Range") this.range = value;
  }
  abort() {
    this.onabort?.();
  }
  send(file: { size: number } | null) {
    if (!file) {
      queries.push(this.range ?? "");
      this.status = states.shift()!;
      queueMicrotask(() => (this.status ? this.onload?.() : this.onerror?.()));
      return;
    }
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
  states = [];
  queries = [];
  urls = [];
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
    states = [308];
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
    expect(urls.some((url) => url.includes("upload-stream"))).toBe(false);
  });

  it("corta después de 3 reintentos", async () => {
    outcomes = [{ status: 500 }, { status: 500 }, { status: 500 }, { status: 500 }];
    states = [308, 308, 308];
    const result = upload();
    await vi.runAllTimersAsync();

    expect(await result).toMatchObject({ message: "Google Drive rechazó la subida (HTTP 500)" });
    expect(puts).toBe(4);
  });

  it("no reintenta un rechazo definitivo (403)", async () => {
    outcomes = [{ status: 403 }];
    const result = upload();
    await vi.runAllTimersAsync();

    expect(await result).toBeInstanceOf(Error);
    expect(puts).toBe(1);
    expect(queries).toEqual([]);
  });

  it.each([
    ["un 5xx", { status: 503 }],
    ["un corte con todo enviado", { sent: 100 }],
  ])("%s con el archivo ya creado: lo detecta y no lo sube de nuevo", async (_caso, outcome) => {
    outcomes = [outcome];
    states = [200];
    const result = upload();
    await vi.runAllTimersAsync();

    expect(await result).toBe("ok");
    expect(puts).toBe(1);
    expect(queries).toEqual(["bytes */100"]);
  });

  it("si no se puede saber si quedó creado, consulta hasta 3 veces y no lo repite", async () => {
    outcomes = [{ status: 503 }];
    states = [0, 503, 429];
    const result = upload();
    await vi.runAllTimersAsync();

    expect(await result).toBeInstanceOf(Error);
    expect(puts).toBe(1);
    expect(queries).toHaveLength(3);
  });

  it("si la primera sesión falla por red y la directa no arranca, cae a genwork", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    outcomes = [{ sent: 0 }, { status: 201 }];
    const result = upload();
    await vi.runAllTimersAsync();

    expect(await result).toBe("ok");
    expect(urls.at(-1)).toContain("/api/upload-stream/w1");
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
