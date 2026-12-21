import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UserContext } from "@/lib/domain/permissions";

/**
 * Permisos por proyecto/sector: tener sesión no alcanza. Cada caso corre con el
 * motor de permisos real; solo se simulan la sesión, el contexto y la base.
 */

const state = vi.hoisted(() => ({
  ctx: null as unknown,
  /** "modelo.método" → implementación. Lo no declarado devuelve vacío. */
  db: {} as Record<string, (args: never) => unknown>,
  calls: [] as { op: string; args: unknown }[],
}));

vi.mock("@/lib/db/client", () => ({
  prisma: new Proxy(
    {},
    {
      get: (_t, model: string) =>
        new Proxy(
          {},
          {
            get: (_m, method: string) => async (args: never) => {
              const op = `${model}.${method}`;
              state.calls.push({ op, args });
              if (state.db[op]) return state.db[op](args);
              if (method === "findMany") return [];
              if (method === "count") return 0;
              if (method.startsWith("find")) return null;
              return {};
            },
          },
        ),
    },
  ),
}));
vi.mock("@/server/auth", () => ({
  requireSession: vi.fn(async () => ({
    user: { id: (state.ctx as UserContext).id, globalRole: (state.ctx as UserContext).globalRole },
  })),
}));
vi.mock("@/server/user-context", () => ({ getUserContext: vi.fn(async () => state.ctx) }));
vi.mock("@/server/events", () => ({ emit: vi.fn() }));
vi.mock("@/lib/mcp/activity", () => ({ logMcpActivity: vi.fn(async () => {}) }));
const share = vi.hoisted(() => vi.fn());
vi.mock("@/lib/storage", () => ({ getStorageProvider: vi.fn(async () => ({ share })) }));
vi.mock("@/lib/storage/access-check", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/storage/access-check")>()),
  resolveWorkPath: vi.fn(async () => "genwork/P/a.txt"),
}));

const USER = randomUUID();
const GROUP = randomUUID();
const OTHER_GROUP = randomUUID();
const WORK = randomUUID();
const SECTOR = randomUUID();
const OTHER_SECTOR = randomUUID();
const STAGE = randomUUID();
const TASK = randomUUID();
const PARENT = randomUUID();

function userCtx(over: Partial<UserContext> = {}): UserContext {
  return {
    id: USER,
    globalRole: "MEMBER",
    memberGroupIds: new Set(),
    adminGroupIds: new Set(),
    grantedSectorIds: new Set(),
    readerGroupIds: new Set(),
    clientWorkIds: new Set(),
    ...over,
  } as UserContext;
}
const outsider = () => userCtx();
const member = () => userCtx({ memberGroupIds: new Set([GROUP]) });

const work = {
  id: WORK,
  name: "Proyecto reservado",
  groupId: GROUP,
  ownerId: null,
  status: "ACTIVE",
  isTemplate: false,
  stageId: null,
  nextcloudFolderPath: null,
  group: { publicRead: false },
};
const sectorOf = (id: string) => ({
  id,
  name: "Sector",
  groupId: id === SECTOR ? GROUP : OTHER_GROUP,
  ownerId: null,
  color: null,
  description: null,
  group: { id: GROUP, name: "Grupo", publicRead: false },
});
const byId = (row: { id: string }) => ({ where }: { where: { id: string } }) => (where.id === row.id ? row : null);

beforeEach(() => {
  state.ctx = outsider();
  state.calls = [];
  state.db = {
    "work.findUnique": byId(work) as never,
    "sector.findUnique": (({ where }: { where: { id: string } }) => sectorOf(where.id)) as never,
    "sector.findMany": (({ where }: { where?: { id?: { in: string[] } } }) =>
      (where?.id?.in ?? []).map(sectorOf)) as never,
  };
});

const wrote = () => state.calls.filter((c) => /\.(create|update|upsert|delete)/.test(c.op)).map((c) => c.op);
const req = (method: string, body?: unknown, url = "http://localhost/api/x") =>
  new Request(url, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
const params = <T extends object>(p: T) => ({ params: Promise.resolve(p) });

type ToolResult = { isError?: boolean; content: { text: string }[] };
async function mcpTool(register: (server: never, ctx: never) => void, name: string, input: object) {
  const tools = new Map<string, (input: object) => Promise<ToolResult>>();
  const server = { registerTool: (n: string, _d: unknown, h: never) => tools.set(n, h) };
  register(server as never, { userId: USER, connectionId: "c", userContext: state.ctx } as never);
  return tools.get(name)!(input);
}

describe("archivado del proyecto", () => {
  beforeEach(() => {
    state.db["archiveRecord.findUnique"] = (() => ({
      status: "FAILED",
      error: "ENOENT: /srv/datos/archives/x.zip",
      packagePath: "/no/existe.zip",
    })) as never;
  });

  it("descarga: sin acceso responde 404 sin tocar el paquete", async () => {
    const { GET } = await import("@/app/api/works/[id]/archive/download/route");
    const res = await GET(req("GET"), params({ id: WORK }));
    expect(res.status).toBe(404);
    expect(state.calls.some((c) => c.op === "archiveRecord.findUnique")).toBe(false);
  });

  it("descarga: con acceso sigue llegando al paquete", async () => {
    state.ctx = member();
    state.db["archiveRecord.findUnique"] = (() => null) as never;
    const { GET } = await import("@/app/api/works/[id]/archive/download/route");
    const res = await GET(req("GET"), params({ id: WORK }));
    expect(res.status).toBe(404);
    expect(state.calls.some((c) => c.op === "archiveRecord.findUnique")).toBe(true);
  });

  it("estado: no devuelve el error crudo", async () => {
    state.ctx = member();
    const { GET } = await import("@/app/api/works/[id]/archive/route");
    const body = await (await GET(req("GET"), params({ id: WORK }))).json();
    expect(body.status).toBe("FAILED");
    expect(body.error).not.toContain("/srv/");
  });
});

describe("favoritos", () => {
  it("API y MCP: sin acceso no marcan ni devuelven el nombre", async () => {
    const { POST } = await import("@/app/api/favorites/route");
    const res = await POST(req("POST", { workId: WORK }), undefined as never);
    expect(res.status).toBe(404);

    const { registerFavoriteTools } = await import("@/lib/mcp/tools/favorites");
    const out = await mcpTool(registerFavoriteTools, "favorite.add", { workId: WORK });
    expect(out.isError).toBe(true);
    expect(JSON.stringify(out)).not.toContain(work.name);
    expect(wrote()).toEqual([]);
  });

  it("con acceso marca el favorito", async () => {
    state.ctx = member();
    const { POST } = await import("@/app/api/favorites/route");
    const res = await POST(req("POST", { workId: WORK }), undefined as never);
    expect(res.status).toBeLessThan(300);
    expect(wrote()).toContain("userFavorite.create");
  });
});

describe("recordatorios", () => {
  const input = (linkType: "WORK" | "SECTOR", linkId: string) => ({
    title: "Aviso",
    scope: "INDIVIDUAL" as const,
    date: new Date("2027-01-01T12:00:00Z").toISOString(),
    recurrenceType: "ONCE" as const,
    weekdays: [],
    leads: [{ daysBefore: 0, minuteOfDay: 540 }],
    linkType,
    linkId,
  });

  it.each([
    ["WORK", WORK],
    ["SECTOR", SECTOR],
  ] as const)("no deja enlazar un %s sin acceso", async (linkType, linkId) => {
    const { createReminder } = await import("@/server/reminders");
    await expect(createReminder(USER, input(linkType, linkId))).rejects.toMatchObject({ status: 404 });
    expect(wrote()).toEqual([]);
  });

  it("con acceso crea el recordatorio enlazado", async () => {
    state.ctx = member();
    const { createReminder } = await import("@/server/reminders");
    await createReminder(USER, input("WORK", WORK));
    expect(wrote()).toContain("reminder.create");
  });

  it("el vínculo no revela nombre ni ruta a un destinatario sin acceso", async () => {
    const { resolveReminderLink } = await import("@/lib/reminders/link");
    expect(await resolveReminderLink("WORK", WORK, outsider())).toEqual({ available: false, path: null, label: null });
    expect(await resolveReminderLink("SECTOR", SECTOR, outsider())).toEqual({
      available: false,
      path: null,
      label: null,
    });
    expect(await resolveReminderLink("WORK", WORK, member())).toMatchObject({ label: work.name });
  });
});

describe("etapa del proyecto", () => {
  async function setStage(stageGroupId: string) {
    state.ctx = member();
    state.db["projectStage.findUnique"] = (() => ({ groupId: stageGroupId, ownerId: null })) as never;
    const { PATCH } = await import("@/app/api/works/[id]/route");
    return PATCH(req("PATCH", { stageId: STAGE }), params({ id: WORK }));
  }

  it("rechaza una etapa de otro ámbito", async () => {
    expect((await setStage(OTHER_GROUP)).status).toBe(404);
    expect(wrote()).toEqual([]);
  });

  it("acepta una etapa del mismo grupo", async () => {
    expect((await setStage(GROUP)).status).toBe(200);
    expect(wrote()).toContain("work.update");
  });
});

describe("autocompletado con contexto", () => {
  async function suggest(query: string) {
    const { GET } = await import("@/app/api/tags/suggest/route");
    return GET(req("GET", undefined, `http://localhost/api/tags/suggest?symbol=@&${query}`), undefined as never);
  }

  it("proyecto o sector sin acceso responden 404", async () => {
    expect((await suggest(`contextWorkId=${WORK}`)).status).toBe(404);
    expect((await suggest(`contextSectorId=${SECTOR}`)).status).toBe(404);
  });

  it("con acceso sugiere", async () => {
    state.ctx = member();
    expect((await suggest(`contextWorkId=${WORK}`)).status).toBe(200);
    expect((await suggest(`contextSectorId=${SECTOR}`)).status).toBe(200);
  });
});

describe("mover bajo otra tarea y edición por MCP", () => {
  const task = (id: string, sectorId: string) => ({
    id,
    workId: null,
    sectorId,
    parentId: null,
    objectiveId: null,
    rawText: "texto reservado",
    displayText: "texto reservado",
    links: [],
    _count: { subtasks: 0 },
    status: { type: "IN_PROGRESS" },
  });

  beforeEach(() => {
    state.ctx = userCtx({ grantedSectorIds: new Set([SECTOR]) });
  });

  it("no deja colgar una tarea de un padre que no se ve", async () => {
    state.db["task.findUnique"] = (() => task(PARENT, OTHER_SECTOR)) as never;
    const { setTaskParent } = await import("@/server/tasks");
    await expect(
      setTaskParent(state.ctx as UserContext, task(TASK, OTHER_SECTOR) as never, PARENT),
    ).rejects.toMatchObject({ status: 404 });
    expect(wrote()).toEqual([]);
  });

  it.each([
    ["task.replaceText", { find: "no está", replace: "x" }],
    ["task.setState", { statusName: "inexistente" }],
  ])("%s sin permiso no devuelve datos de la tarea", async (name, extra) => {
    state.db["task.findUnique"] = (() => task(TASK, OTHER_SECTOR)) as never;
    const { registerTaskTools } = await import("@/lib/mcp/tools/tasks");
    const out = await mcpTool(registerTaskTools, name, { taskId: TASK, ...extra });
    expect(out.isError).toBe(true);
    expect(JSON.stringify(out)).not.toContain("reservado");
    expect(wrote()).toEqual([]);
  });

  it("task.replaceText con permiso sigue informando el fragmento ausente", async () => {
    state.db["task.findUnique"] = (() => task(TASK, SECTOR)) as never;
    const { registerTaskTools } = await import("@/lib/mcp/tools/tasks");
    const out = await mcpTool(registerTaskTools, "task.replaceText", { taskId: TASK, find: "no está", replace: "x" });
    expect(out.content[0].text).toContain("no aparece");
  });
});

describe("referencias en la vista de sector", () => {
  const refTask = {
    id: TASK,
    workId: null,
    work: null,
    sectorId: OTHER_SECTOR,
    homeSector: null,
    parentId: null,
    parent: null,
    position: 0,
    links: [{ type: "REF", targetType: "SECTOR", sectorId: SECTOR, userId: null }],
    labels: [],
    status: { type: "IN_PROGRESS" },
    _count: { subtasks: 0 },
  };

  async function refsFor(ctx: UserContext) {
    state.ctx = ctx;
    state.db["taskLink.findMany"] = (({ where }: { where: { type: string } }) =>
      where.type === "REF" ? [{ task: refTask }] : []) as never;
    const { GET } = await import("@/app/api/sectors/[id]/tasks/route");
    const res = await GET(req("GET"), params({ id: SECTOR }));
    expect(res.status).toBe(200);
    return ((await res.json()) as { refs: unknown[] }).refs;
  }

  it("quien solo lee el sector no recibe referencias ajenas", async () => {
    // Grupo de lectura pública: se ve el sector sin operarlo.
    state.db["sector.findUnique"] = (({ where }: { where: { id: string } }) => ({
      ...sectorOf(where.id),
      group: { id: GROUP, name: "Grupo", publicRead: true },
    })) as never;
    expect(await refsFor(outsider())).toHaveLength(0);
  });

  it("quien opera el sector las sigue viendo", async () => {
    expect(await refsFor(userCtx({ grantedSectorIds: new Set([SECTOR]) }))).toHaveLength(1);
  });
});

describe("compartidos", () => {
  it("revocar exige acceso al proyecto, aun siendo quien lo creó", async () => {
    state.db["fileShare.findFirst"] = (() => ({ id: "s", createdById: USER, work })) as never;
    const { DELETE } = await import("@/app/api/works/[id]/files/share/[shareId]/route");
    const res = await DELETE(req("DELETE"), params({ id: WORK, shareId: "s" }));
    expect(res.status).toBe(403);
    expect(state.calls.some((c) => c.op === "fileShare.findFirst")).toBe(false);
  });

  it("no comparte con un sector que no se ve", async () => {
    state.ctx = member();
    state.db["work.findUnique"] = (() => ({ ...work, nextcloudFolderPath: "genwork/P" })) as never;
    const { POST } = await import("@/app/api/works/[id]/files/share/route");
    const res = await POST(
      req("POST", { mode: "INTERNAL", path: "a.txt", targetSectorId: OTHER_SECTOR }),
      params({ id: WORK }),
    );
    expect(res.status).toBe(400);
    expect(share).not.toHaveBeenCalled();
    expect(wrote()).toEqual([]);
  });
});
