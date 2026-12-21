/**
 * Confinamiento de rutas y nombres en cada ruta de archivos del proyecto
 * (FR-007), con los dos proveedores. Se usan los providers reales con la red
 * mockeada (webdav y fetch) para comprobar qué les llega.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Readable } from "node:stream";
import type { GlobalRole, UserContext } from "@/lib/domain/permissions";
import { NextcloudProvider } from "@/lib/storage/nextcloud";
import { GoogleDriveProvider } from "@/lib/storage/gdrive";
import type { StorageProvider } from "@/lib/storage/provider";
import { isSafeName, isSafeRelativePath } from "@/lib/storage/safeInput";

const mocks = vi.hoisted(() => ({
  getStorageProvider: vi.fn(),
  workFindUnique: vi.fn(),
  dav: {
    exists: vi.fn(),
    getDirectoryContents: vi.fn(),
  },
  fetch: vi.fn(),
  shareFindMany: vi.fn(async (): Promise<unknown[]> => []),
  attachmentCreate: vi.fn(),
}));

vi.mock("webdav", () => ({ createClient: vi.fn(() => mocks.dav) }));
vi.mock("@/lib/storage/google-auth", () => ({ getAccessToken: vi.fn(async () => "token") }));
vi.mock("@/server/auth", () => ({
  requireSession: vi.fn(async () => ({
    user: { id: "user-1", email: "u@x.com", name: "U", globalRole: "MEMBER" },
  })),
  auth: vi.fn(async () => null),
}));
vi.mock("@/server/user-context", () => ({
  getUserContext: vi.fn(
    async (): Promise<UserContext> => ({
      id: "user-1",
      globalRole: "MEMBER" as GlobalRole,
      memberGroupIds: new Set<string>(),
      adminGroupIds: new Set<string>(),
      grantedSectorIds: new Set<string>(),
      readerGroupIds: new Set<string>(),
      clientWorkIds: new Set<string>(),
    }),
  ),
}));
vi.mock("@/lib/db/client", () => ({
  prisma: {
    work: { findUnique: (...args: unknown[]) => mocks.workFindUnique(...args) },
    fileShare: { findMany: mocks.shareFindMany, update: vi.fn(), create: vi.fn(async () => ({ id: "share-1", mode: "LINK" })) },
    attachment: { create: mocks.attachmentCreate, findMany: vi.fn(async () => []), update: vi.fn() },
  },
}));
vi.mock("@/lib/storage", () => ({
  getStorageProvider: (...args: unknown[]) => mocks.getStorageProvider(...args),
}));
vi.mock("@/server/events", () => ({ emit: vi.fn() }));
vi.mock("@/lib/mcp/activity", () => ({ logMcpActivity: vi.fn() }));

vi.stubGlobal("fetch", mocks.fetch);
afterAll(() => vi.unstubAllGlobals());

const base = await import("@/app/api/works/[id]/files/route");
const { GET: download } = await import("@/app/api/works/[id]/files/download/route");
const { POST: folder } = await import("@/app/api/works/[id]/files/folder/route");
const share = await import("@/app/api/works/[id]/files/share/route");
const { POST: upload } = await import("@/app/api/works/[id]/files/upload/route");
const { POST: session } = await import("@/app/api/works/[id]/files/upload/session/route");
const { POST: stream } = await import("@/app/api/upload-stream/[id]/route");
const { POST: attach } = await import("@/app/api/works/[id]/attachments/route");
const { registerAttachmentTools } = await import("@/lib/mcp/tools/attachments");

const params = { params: Promise.resolve({ id: "work-1" }) };
const URL_BASE = "http://localhost/api/works/work-1/files";
const q = (value: string) => encodeURIComponent(value);

const json = (method: string, body: unknown, url = URL_BASE) =>
  new Request(url, { method, body: JSON.stringify(body) });

function form(fileName: string, path?: string) {
  const data = new FormData();
  data.append("file", new File(["hola"], fileName));
  if (path !== undefined) data.append("path", path);
  return new Request(URL_BASE, { method: "POST", body: data });
}

const raw = (name: string, path: string) =>
  new Request(`http://localhost/api/upload-stream/work-1?name=${q(name)}&path=${q(path)}`, {
    method: "POST",
    body: "hola",
    duplex: "half",
  } as RequestInit);

/** Cada operación que recibe una ruta del cliente. */
const PATH_ROUTES: [string, (path: string) => Promise<Response>][] = [
  ["GET /files", (p) => base.GET(new Request(`${URL_BASE}?path=${q(p)}`), params)],
  ["DELETE /files", (p) => base.DELETE(new Request(`${URL_BASE}?path=${q(p)}`, { method: "DELETE" }), params)],
  ["PATCH /files", (p) => base.PATCH(json("PATCH", { path: p, newName: "b.pdf" }), params)],
  ["GET /files/download", (p) => download(new Request(`${URL_BASE}/download?path=${q(p)}`), params)],
  ["POST /files/folder", (p) => folder(json("POST", { path: p, name: "nueva" }), params)],
  ["GET /files/share", (p) => share.GET(new Request(`${URL_BASE}/share?path=${q(p)}`), params)],
  ["POST /files/share", (p) => share.POST(json("POST", { path: p, mode: "LINK" }), params)],
  ["POST /files/upload", (p) => upload(form("a.txt", p), params)],
  ["POST /files/upload/session", (p) => session(json("POST", { path: p, name: "a.txt", size: 4 }), params)],
  ["POST /upload-stream", (p) => stream(raw("a.txt", p), params)],
];

/** Cada operación que recibe un nombre del cliente. */
const NAME_ROUTES: [string, (name: string) => Promise<Response>][] = [
  ["PATCH /files (newName)", (n) => base.PATCH(json("PATCH", { path: "a.pdf", newName: n }), params)],
  ["POST /files/folder", (n) => folder(json("POST", { name: n }), params)],
  ["POST /files/upload", (n) => upload(form(n), params)],
  ["POST /files/upload/session", (n) => session(json("POST", { name: n, size: 4 }), params)],
  ["POST /upload-stream", (n) => stream(raw(n, ""), params)],
  ["POST /attachments", (n) => attach(form(n), params)],
];

const BAD_PATHS = [
  "..",
  "../..",
  "planos/../../OTRO",
  "/etc",
  "%2e%2e",
  "%2E%2E%2Fotro",
  "%252e%252e",
  ".%2e/otro",
  "%2Fetc",
  "..\\otro",
  "..%5Cotro",
  "planos\0",
  "planos%00",
  ".\t./otro",
  "..__PATH_SEPARATOR_POSIX__otro",
  "a__PATH_SEPARATOR_WINDOWS__..",
  "..__PATH_SEPARATOR_POSIX/otro",
  "PATH_SEPARATOR_WINDOWS__otro.txt",
  "planos/PATH_SEPARATOR_WINDOWS/otro",
];

const BAD_NAMES = ["..", ".", "../otro", "a/b", "a\\b", "%2e%2e", "%2e%2e%2fotro", "a\0b", "..__PATH_SEPARATOR_POSIX__b", "PATH_SEPARATOR_WINDOWS__"];

const PROVIDER_OPS = [
  "listShallow",
  "read",
  "upload",
  "createFolder",
  "rename",
  "delete",
  "share",
] as const;

/** Provider real con todas sus operaciones espiadas. */
function spied(provider: StorageProvider) {
  return {
    provider,
    ops: [
      vi.spyOn(provider, "listShallow").mockResolvedValue([]),
      vi.spyOn(provider, "read").mockImplementation(async () => Readable.from(["x"])),
      vi.spyOn(provider, "upload").mockResolvedValue({ filePath: "ok" }),
      vi.spyOn(provider, "createFolder").mockResolvedValue({ path: "ok" }),
      vi.spyOn(provider, "rename").mockResolvedValue({ path: "ok" }),
      vi.spyOn(provider, "delete").mockResolvedValue(undefined),
      vi.spyOn(provider, "share").mockResolvedValue({ providerShareId: "1" }),
    ],
  };
}

const BACKENDS = [
  {
    backend: "Nextcloud",
    root: "/GENWORK_GEN/VENTAS/INFORME_007",
    create: (): StorageProvider =>
      new NextcloudProvider({ url: "https://nube.example.com", adminUser: "admin", adminPassword: "x" }),
  },
  {
    backend: "Drive",
    root: "work-folder-id",
    create: (): StorageProvider =>
      new GoogleDriveProvider({ clientId: "c", clientSecret: "s", refreshToken: "r" }),
  },
];

function useWork(root: string) {
  mocks.workFindUnique.mockResolvedValue({
    id: "work-1",
    groupId: null,
    ownerId: "user-1",
    nextcloudFolderPath: root,
    folderSeq: 7,
    folderEnabledAt: new Date(),
    status: "ACTIVE",
    group: null,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe.each(BACKENDS)("$backend — rutas y nombres del cliente", ({ root, create }) => {
  let ops: ReturnType<typeof spied>["ops"];

  beforeEach(() => {
    const s = spied(create());
    ops = s.ops;
    useWork(root);
    mocks.getStorageProvider.mockResolvedValue(s.provider);
  });

  const expectUntouched = () => {
    ops.forEach((op, i) => expect(op, PROVIDER_OPS[i]).not.toHaveBeenCalled());
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.dav.getDirectoryContents).not.toHaveBeenCalled();
  };

  it.each(PATH_ROUTES)("%s responde 400 sin tocar el proveedor", async (_name, call) => {
    for (const path of BAD_PATHS) {
      const res = await call(path);
      expect(res.status, JSON.stringify(path)).toBe(400);
      const text = await res.text();
      expect(text).toContain("INVALID_PATH");
      expect(text).not.toContain(root);
    }
    expectUntouched();
  });

  it.each(NAME_ROUTES)("%s rechaza nombres inválidos con 400", async (_name, call) => {
    for (const name of BAD_NAMES) {
      const res = await call(name);
      expect(res.status, JSON.stringify(name)).toBe(400);
    }
    expectUntouched();
  });

  it("attachment.upload (MCP) rechaza nombres inválidos", async () => {
    const tools = new Map<string, (args: unknown) => Promise<{ isError?: boolean }>>();
    registerAttachmentTools(
      { registerTool: (n: string, _c: unknown, h: never) => tools.set(n, h) } as unknown as McpServer,
      { userId: "user-1", connectionId: "c", userContext: { id: "user-1", globalRole: "SUPERADMIN" } } as never,
    );
    for (const fileName of BAD_NAMES) {
      const res = await tools.get("attachment.upload")!({
        workId: "work-1",
        fileName,
        mimeType: "text/plain",
        contentBase64: "aG9sYQ==",
      });
      expect(res.isError, JSON.stringify(fileName)).toBe(true);
    }
    expectUntouched();
  });
});

describe("Nextcloud — las rutas anidadas normales siguen funcionando", () => {
  const { root, create } = BACKENDS[0]!;
  const NESTED = "planos/Año 2026/100% final..v2";

  beforeEach(() => {
    useWork(root);
    mocks.dav.exists.mockResolvedValue(true);
    mocks.dav.getDirectoryContents.mockResolvedValue([
      {
        basename: "a.pdf",
        filename: `${root}/${NESTED}/a.pdf`,
        size: 1,
        type: "file",
        lastmod: "",
      },
    ]);
    mocks.getStorageProvider.mockResolvedValue(create());
  });

  it("lista la subcarpeta y devuelve rutas relativas al proyecto", async () => {
    const res = await base.GET(new Request(`${URL_BASE}?path=${q(NESTED)}`), params);

    expect(res.status).toBe(200);
    expect(mocks.dav.getDirectoryContents).toHaveBeenCalledWith(`${root}/${NESTED}`, { deep: false });
    expect((await res.json()).files[0].path).toBe(`${NESTED}/a.pdf`);
  });

  it("sin path lista la raíz", async () => {
    const res = await base.GET(new Request(URL_BASE), params);

    expect(res.status).toBe(200);
    expect(mocks.dav.getDirectoryContents).toHaveBeenCalledWith(root, { deep: false });
  });

  it.each(PATH_ROUTES)("%s acepta una ruta anidada", async (_name, call) => {
    const s = spied(create());
    mocks.getStorageProvider.mockResolvedValue(s.provider);

    const res = await call(NESTED);

    expect(res.status).toBeLessThan(500);
    expect(res.status).not.toBe(400);
  });

  it("descarga con un nombre visible que trae '/' (se limpia)", async () => {
    mocks.getStorageProvider.mockResolvedValue(spied(create()).provider);

    const res = await download(new Request(`${URL_BASE}/download?path=a.pdf&name=${q("10/2026.pdf")}`), params);

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toContain('filename="10-2026.pdf"');
  });
});

it("un texto que no es Unicode válido no sirve como ruta ni como nombre", () => {
  expect(isSafeRelativePath("a/\ud800")).toBe(false);
  expect(isSafeName("a\ud800")).toBe(false);
  expect(isSafeName("informe 😀.pdf")).toBe(true);
});

describe("Nextcloud — el proveedor no manda rutas no canónicas", () => {
  const provider = BACKENDS[0]!.create();

  it.each(["/G/V/../OTRO", "/G/V/..__PATH_SEPARATOR_POSIX__OTRO", "/G/V/PATH_SEPARATOR_WINDOWS__"])("%s", async (path) => {
    await expect(provider.listShallow(path)).rejects.toThrow("inválida");
    await expect(provider.deleteFolder(path)).rejects.toThrow("inválida");
    await expect(provider.createFolder({ folderPath: path, name: "x" })).rejects.toThrow("inválida");
    expect(mocks.dav.exists).not.toHaveBeenCalled();
  });
});

describe("Las respuestas llevan rutas relativas al proyecto", () => {
  const { root, create } = BACKENDS[0]!;

  beforeEach(() => {
    useWork(root);
    const { provider } = spied(create());
    vi.mocked(provider.createFolder).mockResolvedValue({ path: `${root}/planos/nueva` });
    vi.mocked(provider.rename).mockResolvedValue({ path: `${root}/planos/b.pdf` });
    vi.mocked(provider.upload).mockResolvedValue({ filePath: `${root}/planos/a.txt` });
    mocks.getStorageProvider.mockResolvedValue(provider);
    mocks.shareFindMany.mockResolvedValue([{ id: "s1", path: `${root}/planos/a.pdf` }]);
    mocks.attachmentCreate.mockResolvedValue({ id: "att-1", nextcloudPath: `${root}/a.txt` });
  });

  it.each<[string, () => Promise<Response>, unknown]>([
    ["folder", () => folder(json("POST", { path: "planos", name: "nueva" }), params), { path: "planos/nueva" }],
    ["rename", () => base.PATCH(json("PATCH", { path: "planos/a.pdf", newName: "b.pdf" }), params), { path: "planos/b.pdf" }],
    ["upload", () => upload(form("a.txt", "planos"), params), { uploaded: [{ path: "planos/a.txt" }] }],
    ["upload-stream", () => stream(raw("a.txt", "planos"), params), { path: "planos/a.txt" }],
    ["share", () => share.GET(new Request(`${URL_BASE}/share?path=planos/a.pdf`), params), { shares: [{ path: "planos/a.pdf" }] }],
    ["attachments", () => attach(form("a.txt"), params), { id: "att-1", nextcloudPath: "a.txt" }],
  ])("%s", async (_name, call, expected) => {
    const res = await call();
    const body = await res.json();

    expect(res.ok).toBe(true);
    expect(body).toMatchObject(expected as object);
    expect(JSON.stringify(body)).not.toContain(root);
  });
});

describe("Drive — una carpeta del proyecto se navega por ID", () => {
  const { root, create } = BACKENDS[1]!;

  beforeEach(() => {
    useWork(root);
    // `sub-id` cuelga de la carpeta del trabajo; `ajeno-id` no.
    mocks.fetch.mockImplementation(async (url: string) => {
      const parents = url.includes("/files/sub-id") ? [root] : [];
      return { ok: true, status: 200, json: async () => ({ parents }), text: async () => "" };
    });
  });

  it("lista una subcarpeta del proyecto", async () => {
    const s = spied(create());
    mocks.getStorageProvider.mockResolvedValue(s.provider);

    const res = await base.GET(new Request(`${URL_BASE}?path=sub-id`), params);

    expect(res.status).toBe(200);
    expect(s.provider.listShallow).toHaveBeenCalledWith(root, "sub-id");
  });

  it("400 para un ID de fuera del proyecto", async () => {
    const s = spied(create());
    mocks.getStorageProvider.mockResolvedValue(s.provider);

    const res = await base.GET(new Request(`${URL_BASE}?path=ajeno-id`), params);

    expect(res.status).toBe(400);
    expect(s.provider.listShallow).not.toHaveBeenCalled();
  });
});
