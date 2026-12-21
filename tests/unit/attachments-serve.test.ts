import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ findUnique: vi.fn(), level: "read" as "none" | "read" | "operate" }));

vi.mock("@/server/auth", () => ({
  requireSession: vi.fn(async () => ({ user: { id: "user-1", globalRole: "MEMBER" } })),
}));
vi.mock("@/server/user-context", () => ({ getUserContext: vi.fn(async () => ({ id: "user-1" })) }));
vi.mock("@/lib/domain/permissions", () => ({ access: vi.fn(() => mocks.level) }));
vi.mock("@/lib/db/client", () => ({ prisma: { attachment: { findUnique: mocks.findUnique } } }));
vi.mock("@/lib/storage", () => ({
  getStorageProvider: vi.fn(async () => ({ read: vi.fn(async () => Readable.from([Buffer.from("contenido")])) })),
}));

const { GET } = await import("@/app/api/attachments/[id]/route");

async function serve(mimeType: string, fileName = "archivo.bin") {
  mocks.findUnique.mockResolvedValue({
    id: "att-1",
    fileName,
    mimeType,
    nextcloudPath: "/raiz/proyecto/archivo.bin",
    work: { groupId: null, ownerId: "user-1", group: null },
  });
  return GET(new Request("http://localhost/api/attachments/att-1"), {
    params: Promise.resolve({ id: "att-1" }),
  });
}

beforeEach(() => {
  mocks.level = "read";
});

describe("GET /api/attachments/[id]", () => {
  it.each([
    ["image/png", "image/png"],
    ["image/jpeg", "image/jpeg"],
    ["image/gif", "image/gif"],
    ["image/webp", "image/webp"],
    ["IMAGE/PNG", "image/png"],
    ["image/jpeg; charset=binary", "image/jpeg"],
  ])("muestra embebido %s", async (stored, served) => {
    const res = await serve(stored);
    expect(res.headers.get("Content-Type")).toBe(served);
    expect(res.headers.get("Content-Disposition")).toMatch(/^inline;/);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await res.text()).toBe("contenido");
  });

  it.each([
    "image/svg+xml",
    "text/html",
    "application/xhtml+xml",
    "text/xml",
    "application/pdf",
    "application/javascript",
    "image/png, text/html",
    "",
  ])("descarga como binario %j", async (stored) => {
    const res = await serve(stored, "informe.html");
    expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(res.headers.get("Content-Disposition")).toBe(
      "attachment; filename=\"informe.html\"; filename*=UTF-8''informe.html",
    );
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await res.text()).toBe("contenido");
  });

  it("sin acceso al proyecto responde 404", async () => {
    mocks.level = "none";
    expect((await serve("image/png")).status).toBe(404);
  });
});
