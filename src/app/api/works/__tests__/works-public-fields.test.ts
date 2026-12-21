import { beforeEach, describe, expect, it, vi } from "vitest";

/** Ninguna respuesta de proyecto incluye las rutas internas del proveedor de archivos. */

const ROOT = "/RAIZ_EMPRESA/GRUPO/PROYECTO_001";
const ARCHIVE_DIR = "/srv/archivados";

const mocks = vi.hoisted(() => ({
  work: {} as Record<string, unknown>,
}));

vi.mock("@/server/auth", () => ({
  requireSession: vi.fn(async () => ({ user: { id: "user-1", globalRole: "SUPERADMIN" } })),
}));
vi.mock("@/server/user-context", () => ({
  getUserContext: vi.fn(async () => ({
    id: "user-1",
    globalRole: "SUPERADMIN",
    memberGroupIds: new Set<string>(),
    adminGroupIds: new Set<string>(),
    grantedSectorIds: new Set<string>(),
    readerGroupIds: new Set<string>(),
    clientWorkIds: new Set<string>(),
  })),
}));
vi.mock("@/server/works", () => ({
  getWorkWithAccess: vi.fn(async () => ({
    work: mocks.work,
    ctx: { id: "user-1", globalRole: "SUPERADMIN", adminGroupIds: new Set<string>() },
    level: "operate",
  })),
  createWork: vi.fn(async () => ({ work: mocks.work })),
}));
vi.mock("@/server/workScope", () => ({
  canChangeWorkScope: vi.fn(() => true),
  scopeTargetGroups: vi.fn(async () => []),
  changeWorkScope: vi.fn(async () => ({ work: mocks.work, removedLabels: 0 })),
}));
vi.mock("@/lib/storage/queue", () => ({ enqueue: vi.fn() }));
vi.mock("@/server/events", () => ({ emit: vi.fn() }));
vi.mock("@/lib/db/client", () => {
  const empty = vi.fn(async () => []);
  return {
    prisma: {
      work: {
        findUnique: vi.fn(async () => ({
          ...mocks.work,
          group: null,
          stage: null,
          doc: null,
          attachments: [
            { id: "att-1", fileName: "plano.png", size: 4, mimeType: "image/png", nextcloudPath: `${ROOT}/plano.png` },
          ],
          archive: {
            workId: "work-1",
            status: "FAILED",
            packagePath: `${ARCHIVE_DIR}/work-1.zip`,
            error: `ENOENT: no such file or directory, open '${ARCHIVE_DIR}/work-1.zip'`,
          },
          labels: [],
          tasks: [],
          objectives: [],
        })),
        findMany: vi.fn(async () => [{ ...mocks.work, group: null, stage: null }]),
        update: vi.fn(async () => mocks.work),
      },
      task: { findMany: empty, groupBy: empty },
      userFavorite: { findMany: empty },
      workLabel: { findMany: empty },
      archiveRecord: { findUnique: vi.fn(async () => ({ status: "READY" })), update: vi.fn() },
      $transaction: vi.fn(async () => [{}, mocks.work]),
    },
  };
});

const list = await import("@/app/api/works/route");
const detail = await import("@/app/api/works/[id]/route");
const scope = await import("@/app/api/works/[id]/scope/route");
const confirm = await import("@/app/api/works/[id]/archive/confirm/route");

const params = { params: Promise.resolve({ id: "work-1" }) };
const request = (method = "GET", body?: unknown) =>
  new Request("http://localhost/api/works/work-1", {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

beforeEach(() => {
  mocks.work = {
    id: "work-1",
    name: "Proyecto",
    status: "ACTIVE",
    isTemplate: false,
    groupId: null,
    ownerId: "user-1",
    folderSeq: 1,
    nextcloudFolderPath: ROOT,
  };
});

describe("respuestas de proyectos sin rutas del proveedor", () => {
  it("detalle: adjunto y archivado conservan sus datos sin las rutas", async () => {
    const res = await detail.GET(request(), params);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain(ROOT);
    expect(body).not.toHaveProperty("nextcloudFolderPath");
    expect(body.attachments).toEqual([{ id: "att-1", fileName: "plano.png", size: 4, mimeType: "image/png" }]);
    expect(JSON.stringify(body)).not.toContain(ARCHIVE_DIR);
    expect(body.archive).toEqual({ workId: "work-1", status: "FAILED" });
  });

  it.each([
    ["listado", () => list.GET(request(), { params: Promise.resolve({}) })],
    ["alta", () => list.POST(request("POST", { name: "Proyecto" }), { params: Promise.resolve({}) })],
    ["edición", () => detail.PATCH(request("PATCH", { description: "x" }), params)],
    ["cambio de grupo", () => scope.POST(request("POST", { groupId: null }), params)],
    ["archivado", () => confirm.POST(request("POST"), params)],
  ])("%s", async (_name, call) => {
    const res = await call();
    expect(res.ok).toBe(true);
    const text = await res.text();
    expect(text).toContain("work-1");
    expect(text).not.toContain("nextcloudFolderPath");
    expect(text).not.toContain(ROOT);
  });
});
