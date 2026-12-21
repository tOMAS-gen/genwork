import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";

const storageMock = vi.hoisted(() => ({ assertDownloadable: vi.fn(), read: vi.fn() }));
const davMock = vi.hoisted(() => ({ exists: vi.fn() }));

vi.mock("webdav", () => ({ createClient: vi.fn(() => davMock) }));
vi.mock("@/server/guards", () => ({ requireInternal: vi.fn(async () => ({ user: { id: "u1" } })) }));
vi.mock("@/lib/storage", () => ({ getStorageProvider: vi.fn(async () => storageMock) }));
vi.mock("@/lib/storage/identity", () => ({ StorageIdentityMissingError: class extends Error {} }));
vi.mock("@/lib/storage/access-check", () => ({
  assertWorkAccess: vi.fn(async () => ({ work: { nextcloudFolderPath: "/genwork/G/001" } })),
  resolveWorkPath: vi.fn(async (_s: unknown, root: string, path: string) => `${root}/${path}`),
}));
vi.mock("@/lib/storage/google-auth", () => ({ getAccessToken: vi.fn(async () => "token") }));

import { GET } from "@/app/api/works/[id]/files/download/route";
import { downloadWorkFile } from "@/components/files/downloadFile";
import { GoogleDriveProvider } from "@/lib/storage/gdrive";
import { NextcloudProvider } from "@/lib/storage/nextcloud";

function get(query: string) {
  return GET(new Request(`http://app/api/works/w1/files/download?${query}`), {
    params: Promise.resolve({ id: "w1" }),
  });
}

beforeEach(() => vi.resetAllMocks());
afterEach(() => vi.unstubAllGlobals());

describe("GET files/download?check=1", () => {
  beforeEach(async () => {
    const { requireInternal } = await import("@/server/guards");
    const { getStorageProvider } = await import("@/lib/storage");
    const access = await import("@/lib/storage/access-check");
    vi.mocked(requireInternal).mockResolvedValue({ user: { id: "u1" } } as never);
    vi.mocked(getStorageProvider).mockResolvedValue(storageMock as never);
    vi.mocked(access.assertWorkAccess).mockResolvedValue({ work: { nextcloudFolderPath: "/genwork/G/001" } } as never);
    vi.mocked(access.resolveWorkPath).mockImplementation(async (_s, root, path) => `${root}/${path}`);
  });

  it("204 sin leer el archivo cuando se puede descargar", async () => {
    const res = await get("path=a.pdf&check=1");

    expect(res.status).toBe(204);
    expect(storageMock.assertDownloadable).toHaveBeenCalledWith("/genwork/G/001/a.pdf");
    expect(storageMock.read).not.toHaveBeenCalled();
  });

  it.each([
    ["NOT_FOUND", 404],
    ["NOT_DOWNLOADABLE", 409],
  ])("%s → %i con el mensaje en JSON", async (code, status) => {
    storageMock.assertDownloadable.mockRejectedValue(Object.assign(new Error("no se puede"), { code }));

    const res = await get("path=a.pdf&check=1");

    expect(res.status).toBe(status);
    expect((await res.json()).error).toMatchObject({ code, message: expect.any(String) });
  });

  it("sin check manda el archivo", async () => {
    storageMock.read.mockResolvedValue(Readable.from([Buffer.from("hola")]));

    const res = await get("path=a.pdf");

    expect(res.headers.get("content-disposition")).toContain("attachment");
    expect(await res.text()).toBe("hola");
  });
});

describe("assertDownloadable", () => {
  const nextcloud = new NextcloudProvider({ url: "http://nc", adminUser: "a", adminPassword: "b" });
  const drive = new GoogleDriveProvider({ clientId: "c", clientSecret: "s", refreshToken: "r" });
  const driveResponds = (body: unknown, status = 200) =>
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));

  it("Nextcloud: NOT_FOUND si el archivo no está", async () => {
    davMock.exists.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    await expect(nextcloud.assertDownloadable("/g/a.pdf")).resolves.toBeUndefined();
    await expect(nextcloud.assertDownloadable("/g/a.pdf")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("Drive: un archivo común se puede descargar", async () => {
    driveResponds({ mimeType: "application/pdf" });
    await expect(drive.assertDownloadable("id1")).resolves.toBeUndefined();
  });

  it("Drive: 404 → NOT_FOUND", async () => {
    driveResponds({}, 404);
    await expect(drive.assertDownloadable("id1")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("Drive: un documento de Google no tiene contenido para bajar", async () => {
    driveResponds({ mimeType: "application/vnd.google-apps.document" });
    await expect(drive.assertDownloadable("id1")).rejects.toMatchObject({ code: "NOT_DOWNLOADABLE" });
  });
});

describe("downloadWorkFile — el error se muestra, no se guarda como archivo", () => {
  const file = { path: "sub/Informe final.pdf", name: "Informe final.pdf" };
  const anchor = { href: "", download: "", click: vi.fn(), remove: vi.fn() };

  beforeEach(() => {
    vi.stubGlobal("document", { createElement: () => anchor, body: { appendChild: vi.fn() } });
  });

  it("si se puede, el navegador descarga la URL del archivo", async () => {
    const fetchMock = vi.fn<(url: string) => Promise<Response>>(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    await downloadWorkFile("w1", file);

    const url = "/api/works/w1/files/download?path=sub%2FInforme%20final.pdf&name=Informe%20final.pdf";
    expect(fetchMock).toHaveBeenCalledWith(`${url}&check=1`);
    expect(anchor).toMatchObject({ href: url, download: "Informe final.pdf" });
    expect(anchor.click).toHaveBeenCalledOnce();
  });

  it.each([
    [() => new Response('{"error":{"message":"El archivo no existe"}}', { status: 404 }), "El archivo no existe"],
    [() => new Response("<html>Bad gateway</html>", { status: 502 }), "Error del servidor (HTTP 502)"],
  ])("ante un error no descarga nada y lo informa", async (response, message) => {
    vi.stubGlobal("fetch", vi.fn(async () => response()));

    await expect(downloadWorkFile("w1", file)).rejects.toThrow(message);
    expect(anchor.click).not.toHaveBeenCalled();
  });

  it("sin conexión también lo informa", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));

    await expect(downloadWorkFile("w1", file)).rejects.toThrow("Se cortó la conexión");
    expect(anchor.click).not.toHaveBeenCalled();
  });
});
