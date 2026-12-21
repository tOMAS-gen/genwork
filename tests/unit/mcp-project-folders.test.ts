import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UserContext } from "@/lib/domain/permissions";
import type { McpAuth } from "@/server/mcp-auth";

/**
 * Feature 063: las herramientas MCP de carpetas siguen el mismo modelo de
 * permisos que los proyectos (ámbito + rol con escritura).
 */

const mocks = vi.hoisted(() => ({
  workFindUnique: vi.fn(),
  workUpdate: vi.fn(),
  folderFindMany: vi.fn(),
  folderFindUnique: vi.fn(),
  folderCreate: vi.fn(),
  folderDelete: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({
  prisma: {
    work: { findUnique: mocks.workFindUnique, update: mocks.workUpdate },
    projectFolder: {
      findMany: mocks.folderFindMany,
      findUnique: mocks.folderFindUnique,
      create: mocks.folderCreate,
      delete: mocks.folderDelete,
    },
  },
}));

const { registerProjectFolderTools } = await import("@/lib/mcp/tools/projectFolders");
const { registerWorkTools } = await import("@/lib/mcp/tools/works");

type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: { text: string }[] }>;

function tools(overrides: Partial<UserContext> = {}) {
  const userContext: UserContext = {
    id: "user-1",
    globalRole: "MEMBER",
    memberGroupIds: new Set(["group-1"]),
    adminGroupIds: new Set(),
    grantedSectorIds: new Set(),
    readerGroupIds: new Set(),
    clientWorkIds: new Set(),
    ...overrides,
  };
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool: (name: string, _config: unknown, handler: Handler) => handlers.set(name, handler),
  } as unknown as McpServer;
  const ctx = { userId: "user-1", connectionId: "conn-1", userContext } as McpAuth;
  registerProjectFolderTools(server, ctx);
  registerWorkTools(server, ctx);
  return (name: string, args: Record<string, unknown>) => handlers.get(name)!(args);
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.folderFindMany.mockResolvedValue([]);
});

describe("MCP — carpetas de proyectos", () => {
  it("no crea en un grupo ajeno", async () => {
    const res = await tools()("projectFolder.create", { name: "Acme", groupId: "group-2" });
    expect(res.isError).toBe(true);
    expect(mocks.folderCreate).not.toHaveBeenCalled();
  });

  it("no borra carpetas de un ámbito que no ve", async () => {
    mocks.folderFindUnique.mockResolvedValue({ id: "f", name: "X", groupId: "group-2", ownerId: null, group: null });
    const res = await tools()("projectFolder.delete", { projectFolderId: "f" });
    expect(res.isError).toBe(true);
    expect(mocks.folderDelete).not.toHaveBeenCalled();
  });

  it("un READER no crea ni mete proyectos en carpetas, ni en su espacio personal", async () => {
    const call = tools({ globalRole: "READER" });
    expect((await call("projectFolder.create", { name: "Casa" })).isError).toBe(true);

    mocks.workFindUnique.mockResolvedValue({
      id: "w",
      name: "Mío",
      groupId: null,
      ownerId: "user-1",
      isTemplate: false,
      status: "ACTIVE",
      projectFolderId: null,
      group: null,
    });
    expect((await call("work.update", { workId: "w", projectFolderId: "f" })).isError).toBe(true);
    expect(mocks.workUpdate).not.toHaveBeenCalled();
  });

  it("work.update no acepta una carpeta de otro ámbito", async () => {
    mocks.workFindUnique.mockResolvedValue({
      id: "w",
      name: "Informe",
      groupId: "group-1",
      ownerId: null,
      isTemplate: false,
      status: "ACTIVE",
      projectFolderId: null,
      group: { id: "group-1", name: "Ventas", publicRead: false },
    });
    mocks.folderFindUnique.mockResolvedValue({ id: "f", name: "Casa", groupId: null, ownerId: "user-1" });

    const res = await tools()("work.update", { workId: "w", projectFolderId: "f" });

    expect(res.isError).toBe(true);
    expect(mocks.workUpdate).not.toHaveBeenCalled();
  });
});
