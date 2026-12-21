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
    "sector.findMany": ((args?: { where?: { id?: { in: string[] } } }) =>
      (args?.where?.id?.in ?? []).map(sectorOf)) as never,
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

describe("estados de tarea globales", () => {
  const STATUS = randomUUID();
  const globalStatus = { id: STATUS, name: "Pendiente", type: "IN_PROGRESS", groupId: null, ownerId: null, sectorId: null };

  beforeEach(() => {
    state.db["taskStatus.findUnique"] = (() => globalStatus) as never;
    state.db["taskStatus.findMany"] = (() => [
      globalStatus,
      { ...globalStatus, id: randomUUID(), name: "En curso" },
      { ...globalStatus, id: randomUUID(), name: "Hecha", type: "FINAL" },
    ]) as never;
    state.db["taskStatus.update"] = (() => globalStatus) as never;
  });

  async function both(ctx: UserContext) {
    state.ctx = ctx;
    const { PATCH, DELETE } = await import("@/app/api/task-statuses/[id]/route");
    const patch = await PATCH(req("PATCH", { name: "Otro" }), params({ id: STATUS }));
    const del = await DELETE(req("DELETE"), params({ id: STATUS }));
    return [patch.status, del.status];
  }

  it("ni un miembro ni un admin de grupo los editan o borran", async () => {
    expect(await both(member())).toEqual([403, 403]);
    expect(await both(userCtx({ adminGroupIds: new Set([GROUP]), memberGroupIds: new Set([GROUP]) }))).toEqual([403, 403]);
    expect(wrote()).toEqual([]);
  });

  it("el administrador del sistema sí", async () => {
    expect(await both(userCtx({ globalRole: "SUPERADMIN" }))).toEqual([200, 204]);
  });
});

describe("autocompletado de sectores", () => {
  it.each(["#", "@"])("%s solo sugiere sectores que se ven", async (symbol) => {
    state.ctx = member();
    state.db["sector.findMany"] = (() => [
      sectorOf(SECTOR),
      sectorOf(OTHER_SECTOR),
      { ...sectorOf(randomUUID()), groupId: null, ownerId: randomUUID(), group: null },
    ]) as never;
    const { GET } = await import("@/app/api/tags/suggest/route");
    const url = `http://localhost/api/tags/suggest?symbol=${encodeURIComponent(symbol)}&contextWorkId=${WORK}`;
    const res = await GET(req("GET", undefined, url), undefined as never);
    const items = (await res.json()) as { id: string; type: string }[];
    expect(items.filter((i) => i.type === "sector").map((i) => i.id)).toEqual([SECTOR]);
  });
});

describe("sectores y etapas: administración", () => {
  it("editar o borrar un sector: mismo 403 exista o no, sin consultarlo", async () => {
    state.ctx = member();
    const { PATCH, DELETE } = await import("@/app/api/sectors/[id]/route");
    expect((await PATCH(req("PATCH", { name: "X" }), params({ id: SECTOR }))).status).toBe(403);
    expect((await DELETE(req("DELETE"), params({ id: SECTOR }))).status).toBe(403);
    expect(state.calls).toEqual([]);
  });

  it("el duplicado de una etapa personal se busca solo entre las propias", async () => {
    state.db["projectStage.findUnique"] = (() => ({ id: STAGE, groupId: null, ownerId: USER })) as never;
    const { PATCH } = await import("@/app/api/stages/[id]/route");
    expect((await PATCH(req("PATCH", { name: "Nueva" }), params({ id: STAGE }))).status).toBe(200);
    const dup = state.calls.find((c) => c.op === "projectStage.findFirst");
    expect(dup?.args).toMatchObject({ where: { groupId: null, ownerId: USER } });
  });
});

describe("recordatorios por MCP con cuenta de solo lectura", () => {
  const reader = () => userCtx({ globalRole: "READER", memberGroupIds: new Set([GROUP]) });

  it("no crea ni cancela, aunque conserve la membresía del grupo", async () => {
    state.ctx = reader();
    state.db["reminder.findUnique"] = (() => ({ id: "r", title: "Aviso", scope: "GROUP", groupId: GROUP })) as never;
    const { registerReminderTools } = await import("@/lib/mcp/tools/reminders");
    const created = await mcpTool(registerReminderTools, "reminder.create", {
      title: "Aviso",
      scope: "GROUP",
      groupId: GROUP,
      date: "2027-01-01T12:00:00Z",
    });
    const cancelled = await mcpTool(registerReminderTools, "reminder.cancel", { reminderId: randomUUID() });
    expect([created.isError, cancelled.isError]).toEqual([true, true]);
    expect(wrote()).toEqual([]);
  });

  it("un miembro con escritura los cancela", async () => {
    state.ctx = member();
    state.db["reminder.findUnique"] = (() => ({ id: "r", title: "Aviso", scope: "GROUP", groupId: GROUP })) as never;
    const { registerReminderTools } = await import("@/lib/mcp/tools/reminders");
    const out = await mcpTool(registerReminderTools, "reminder.cancel", { reminderId: randomUUID() });
    expect(out.isError).toBeUndefined();
    expect(wrote()).toContain("reminder.delete");
  });
});

describe("etiquetas por MCP", () => {
  it("label.unassign busca la clave solo en el ámbito del proyecto", async () => {
    state.ctx = member();
    const { registerLabelTools } = await import("@/lib/mcp/tools/labels");
    await mcpTool(registerLabelTools, "label.unassign", { workId: WORK, key: "Cliente" });
    const lookup = state.calls.find((c) => c.op === "labelKey.findFirst");
    expect(lookup?.args).toMatchObject({
      where: { OR: [{ groupId: null, ownerId: null }, { groupId: GROUP, ownerId: null }] },
    });
  });
});

describe("/proyecto en el texto de una tarea", () => {
  const target = { ...work, id: randomUUID(), name: "Secreto" };

  async function resolve(ctx: UserContext, name: string) {
    state.db["work.findMany"] = (() => [target]) as never;
    const { resolveTask } = await import("@/server/tasks");
    return resolveTask(ctx, { rawText: `Comprar cable /${name}`, contextWorkId: WORK });
  }

  it("un proyecto que no se ve responde igual que uno inexistente", async () => {
    const sectorOnly = userCtx({ grantedSectorIds: new Set([SECTOR]) });
    const hidden = await resolve(sectorOnly, "Secreto").catch((e) => e);
    const missing = await resolve(sectorOnly, "Nada").catch((e) => e);
    expect([hidden.status, missing.status]).toEqual([409, 409]);
    expect(hidden.message).toBe(missing.message);
  });

  it("quien opera el grupo lo direcciona", async () => {
    expect((await resolve(member(), "Secreto")).workId).toBe(target.id);
  });
});

describe("carpetas de proyectos (feature 063)", () => {
  const FOLDER = randomUUID();
  const OTHER_FOLDER = randomUUID();
  const folderOf = (id: string) => ({
    id,
    name: id === FOLDER ? "Acme" : "Cliente reservado",
    groupId: id === FOLDER ? GROUP : OTHER_GROUP,
    ownerId: null,
    group: { id: id === FOLDER ? GROUP : OTHER_GROUP, name: "Grupo", publicRead: false },
    _count: { works: 1 },
  });
  const publicFolder = { ...folderOf(FOLDER), group: { id: GROUP, name: "Grupo", publicRead: true } };
  const reader = () => userCtx({ globalRole: "READER", memberGroupIds: new Set([GROUP]) });

  beforeEach(() => {
    state.db["projectFolder.findUnique"] = (({ where }: { where: { id: string } }) =>
      where.id === FOLDER || where.id === OTHER_FOLDER ? folderOf(where.id) : null) as never;
    state.db["projectFolder.findMany"] = (() => [folderOf(FOLDER), folderOf(OTHER_FOLDER)]) as never;
    state.db["projectFolder.update"] = (() => folderOf(FOLDER)) as never;
    state.db["projectFolder.create"] = (() => folderOf(FOLDER)) as never;
  });

  async function renameAndDelete(id: string) {
    const { PATCH, DELETE } = await import("@/app/api/project-folders/[id]/route");
    return [
      await PATCH(req("PATCH", { name: "Otra" }), params({ id })),
      await DELETE(req("DELETE"), params({ id })),
    ];
  }

  it("API: una carpeta que no se ve responde igual que una inexistente", async () => {
    state.ctx = member();
    const hidden = await renameAndDelete(OTHER_FOLDER);
    const missing = await renameAndDelete(randomUUID());
    expect(hidden.map((r) => r.status)).toEqual([404, 404]);
    expect(missing.map((r) => r.status)).toEqual([404, 404]);
    expect(await hidden[0].json()).toEqual(await missing[0].json());
    expect(wrote()).toEqual([]);
  });

  it("API: quien solo lee el grupo recibe 403 y no escribe", async () => {
    state.db["projectFolder.findUnique"] = (() => publicFolder) as never;
    expect((await renameAndDelete(FOLDER)).map((r) => r.status)).toEqual([403, 403]);
    expect(wrote()).toEqual([]);
  });

  it("API: quien opera el grupo renombra y borra", async () => {
    state.ctx = member();
    expect((await renameAndDelete(FOLDER)).map((r) => r.status)).toEqual([200, 204]);
    expect(wrote()).toEqual(["projectFolder.update", "projectFolder.delete"]);
  });

  it("API: no se crea en un grupo ajeno ni con cuenta de solo lectura", async () => {
    const { POST } = await import("@/app/api/project-folders/route");
    const create = () => POST(req("POST", { name: "Nueva", groupId: GROUP }), undefined as never);
    expect((await create()).status).toBe(403);
    state.ctx = reader();
    expect((await create()).status).toBe(403);
    expect(wrote()).toEqual([]);
  });

  it("API y MCP: el listado solo trae las carpetas que se ven, también filtrando por grupo", async () => {
    state.ctx = member();
    const { GET } = await import("@/app/api/project-folders/route");
    for (const query of ["", `?groupId=${OTHER_GROUP}`]) {
      const res = await GET(req("GET", undefined, `http://localhost/api/project-folders${query}`), undefined as never);
      expect(((await res.json()) as { id: string }[]).map((f) => f.id)).toEqual([FOLDER]);
    }
    const { registerProjectFolderTools } = await import("@/lib/mcp/tools/projectFolders");
    const out = await mcpTool(registerProjectFolderTools, "projectFolder.list", { groupId: OTHER_GROUP });
    expect(JSON.stringify(out)).not.toContain("Cliente reservado");
  });

  it.each([
    ["projectFolder.rename", { name: "Otra" }],
    ["projectFolder.delete", {}],
  ])("MCP: %s sin acceso no escribe ni revela la carpeta", async (name, extra) => {
    state.ctx = member();
    const { registerProjectFolderTools } = await import("@/lib/mcp/tools/projectFolders");
    const run = (projectFolderId: string) =>
      mcpTool(registerProjectFolderTools, name, { projectFolderId, ...extra });
    const hidden = await run(OTHER_FOLDER);
    expect(hidden.isError).toBe(true);
    expect(hidden).toEqual(await run(randomUUID()));
    expect(wrote()).toEqual([]);
  });

  it.each([
    ["projectFolder.rename", { name: "Otra" }],
    ["projectFolder.delete", {}],
  ])("MCP: %s con cuenta de solo lectura no escribe", async (name, extra) => {
    state.ctx = reader();
    state.db["projectFolder.findUnique"] = (() => publicFolder) as never;
    const { registerProjectFolderTools } = await import("@/lib/mcp/tools/projectFolders");
    const out = await mcpTool(registerProjectFolderTools, name, { projectFolderId: FOLDER, ...extra });
    expect(out.isError).toBe(true);
    expect(wrote()).toEqual([]);
  });

  describe("al editar o crear un proyecto", () => {
    async function patch(body: object) {
      const { PATCH } = await import("@/app/api/works/[id]/route");
      return PATCH(req("PATCH", body), params({ id: WORK }));
    }

    beforeEach(() => {
      state.ctx = member();
      state.db["projectStage.findUnique"] = (({ where }: { where: { id: string } }) => ({
        groupId: where.id === STAGE ? GROUP : OTHER_GROUP,
        ownerId: null,
      })) as never;
    });

    it("una carpeta de otro ámbito responde igual que una inexistente", async () => {
      const hidden = await patch({ projectFolderId: OTHER_FOLDER });
      const missing = await patch({ projectFolderId: randomUUID() });
      expect([hidden.status, missing.status]).toEqual([400, 400]);
      expect(await hidden.json()).toEqual(await missing.json());

      const { POST } = await import("@/app/api/works/route");
      const created = await POST(
        req("POST", { name: "Nuevo", groupId: GROUP, projectFolderId: OTHER_FOLDER }),
        undefined as never,
      );
      expect(created.status).toBe(400);
      expect(wrote()).toEqual([]);
    });

    it("carpeta y etapa se validan juntas: si una no corresponde, no se guarda nada", async () => {
      expect((await patch({ projectFolderId: FOLDER, stageId: randomUUID() })).status).toBe(404);
      expect((await patch({ projectFolderId: OTHER_FOLDER, stageId: STAGE })).status).toBe(400);
      expect(wrote()).toEqual([]);
    });

    it("carpeta y etapa del mismo grupo se guardan juntas", async () => {
      expect((await patch({ projectFolderId: FOLDER, stageId: STAGE })).status).toBe(200);
      expect(state.calls.find((c) => c.op === "work.update")?.args).toMatchObject({
        data: { projectFolderId: FOLDER, stageId: STAGE },
      });
    });

    it("sin acceso al proyecto responde 404 sin consultar la carpeta", async () => {
      state.ctx = outsider();
      expect((await patch({ projectFolderId: FOLDER })).status).toBe(404);
      expect(state.calls.some((c) => c.op.startsWith("projectFolder."))).toBe(false);
    });
  });
});
