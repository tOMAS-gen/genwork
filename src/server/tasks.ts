/**
 * Servicio de tareas: parseo de etiquetas (fuente de verdad en el backend, FR-008),
 * resolución a entidades del ámbito, permisos y vínculos tipados.
 */

import { prisma } from "@/lib/db/client";
import { parseTags, tagsBySymbol } from "@/lib/domain/tags/parser";
import { matchByTag, tagMatchesName } from "@/lib/domain/tags/matching";
import { parseDates } from "@/lib/domain/dates/parser";
import { applyStatusChange } from "@/lib/domain/tasks/state";
import {
  resolveApplicableStatusSet,
  initialStatus,
  reassignOnSectorChange,
  pickStatusSectorId,
  type TaskScopeRef,
  type TaskStatusRef,
} from "@/lib/domain/tasks/statusResolution";
import { deriveParentStatusId } from "@/lib/domain/tasks/parentStatus";
import {
  access,
  accessSector,
  canAddress,
  canToggle,
  taskAccess,
  type Scope,
  type SectorRef,
  type TaskRef,
  type UserContext,
} from "@/lib/domain/permissions";
import { ApiError, badRequest, conflict, forbidden, notFound } from "@/server/api";
import { emit } from "@/server/events";
import { NOT_TEMPLATE_WORK } from "@/server/workFilters";
import { requireWorkAccess } from "@/server/works";
import { OBJECTIVE_REF_SELECT } from "@/lib/domain/objectives/select";
import { sameIdSet } from "@/lib/domain/objectives/ordering";
import type {
  Objective,
  Prisma,
  Sector,
  Task,
  TaskLink,
  TaskStatus,
  User,
  Work,
  Group,
} from "@prisma/client";

async function ensureDefaultStatusesForScope(
  scope: TaskScopeRef,
  db: DbClient = prisma,
): Promise<void> {
  const target = scope.workScope
    ? {
        groupId: scope.workScope.groupId,
        ownerId: scope.workScope.ownerId,
        sectorId: null,
      }
    : scope.execSector
      ? {
          groupId: null,
          ownerId: null,
          sectorId: scope.execSector.id,
        }
      : {
          groupId: null,
          ownerId: null,
          sectorId: null,
        };

  const existing = await db.taskStatus.count({ where: target });
  if (existing > 0) return;

  await db.taskStatus.createMany({
    data: [
      { ...target, name: "Pendiente", color: "#94a3b8", type: "IN_PROGRESS", sortOrder: 0 },
      { ...target, name: "Hecha", color: "#22c55e", type: "FINAL", sortOrder: 1 },
    ],
  });
}

export type TaskWithLinks = Task & {
  links: (TaskLink & { sector: Sector | null; user: Pick<User, "id" | "name"> | null })[];
  work: Pick<Work, "id" | "name"> | null;
  homeSector: Pick<Sector, "id" | "name"> | null;
  status: TaskStatus;
  /** objetivos: referencia mínima al objetivo (chip "Proyecto › Objetivo"); null si es general. */
  objective: Pick<Objective, "id" | "title" | "position"> | null;
};

/**
 * Include de `TaskWithLinks`. Exportado (objetivos) para que el MCP use el
 * mismo en vez de una copia local que se desincronice. `OBJECTIVE_REF_SELECT`
 * viene de un módulo hoja: ver el comentario de `objectives/select.ts` sobre
 * el import circular con `taskDto.ts`.
 */
export const taskWithLinksInclude = {
  links: { include: { sector: true, user: { select: { id: true, name: true } } } },
  work: { select: { id: true, name: true } },
  homeSector: { select: { id: true, name: true } },
  status: true,
  objective: OBJECTIVE_REF_SELECT,
} satisfies Prisma.TaskInclude;

/** Cliente Prisma o de transacción — las consultas de scope funcionan con cualquiera de los dos. */
type DbClient = typeof prisma | Prisma.TransactionClient;

/**
 * Scope de estado de una tarea (research.md D2, ajustado por feature 044): su sector EXEC
 * (pertenencia, `#`) si tiene uno, más SIEMPRE el scope de su trabajo. El sector es
 * catálogo global (feature 044) y ya no aporta groupId/ownerId, así que el workScope es el
 * default del que hereda una tarea cuyo sector EXEC no tiene conjunto propio de estados.
 */
export async function resolveStatusScope(
  workId: string | null,
  homeSectorId: string | null,
  execSectorIds: readonly string[],
  db: DbClient = prisma,
): Promise<TaskScopeRef> {
  let workScope: TaskScopeRef["workScope"] = null;
  if (workId) {
    const work = await db.work.findUnique({ where: { id: workId } });
    if (work) workScope = { groupId: work.groupId, ownerId: work.ownerId };
  }

  // Con varios sectores EXEC, el que aporta el override se elige de forma estable (ver
  // `pickStatusSectorId`); la consulta solo hace falta cuando hay más de uno para elegir.
  let sectorsWithOwn = new Set<string>();
  if (execSectorIds.length > 1) {
    const rows = await db.taskStatus.findMany({
      where: { sectorId: { in: [...execSectorIds] } },
      select: { sectorId: true },
      distinct: ["sectorId"],
    });
    sectorsWithOwn = new Set(rows.map((r) => r.sectorId as string));
  }
  const sectorId = pickStatusSectorId(execSectorIds, sectorsWithOwn, homeSectorId);
  if (sectorId) {
    const sector = await db.sector.findUnique({ where: { id: sectorId } });
    // El sector es catálogo global (feature 044): ya no aporta groupId/ownerId; solo su
    // id sirve para el override de estados por sector (TaskStatus.sectorId). El workScope
    // viaja igual para servir de fallback si el sector no tiene conjunto propio.
    if (sector) return { execSector: { id: sector.id, groupId: null, ownerId: null }, workScope };
  }
  return { execSector: null, workScope };
}

/**
 * Candidatos de TaskStatus para un scope: el override de sector (si aplica) + el default de
 * grupo/owner del work + SIEMPRE el conjunto global (groupId/ownerId/sectorId los 3 `null`),
 * que sirve de fallback de última instancia cuando ninguno de los otros conjuntos aplica
 * (ver `resolveApplicableStatusSet`, que solo lo usa si no encontró nada más específico).
 */
export async function fetchStatusCandidates(
  scope: TaskScopeRef,
  db: DbClient = prisma,
): Promise<TaskStatusRef[]> {
  const orFilters: Prisma.TaskStatusWhereInput[] = [
    { groupId: null, ownerId: null, sectorId: null }, // conjunto global — fallback de última instancia
  ];
  if (scope.execSector) orFilters.push({ sectorId: scope.execSector.id });
  // El default del work viaja siempre: es el fallback de un sector EXEC sin conjunto propio.
  if (scope.workScope) {
    if (scope.workScope.groupId) orFilters.push({ groupId: scope.workScope.groupId });
    if (scope.workScope.ownerId) orFilters.push({ ownerId: scope.workScope.ownerId });
  }
  return db.taskStatus.findMany({ where: { OR: orFilters } });
}

export function execSectorIdsOf(links: readonly { type: string; sectorId: string | null }[]): string[] {
  return links.filter((l) => l.type === "EXEC" && l.sectorId).map((l) => l.sectorId as string);
}

/**
 * Conjunto aplicable de un `TaskStatus` para incluir en respuestas de listado
 * (selector de estado en la UI, FR-011). No se restringe a nombre único: el
 * cliente resuelve display.
 */
export function statusOptionDto(s: TaskStatusRef) {
  return { id: s.id, name: s.name, color: s.color, type: s.type, sortOrder: s.sortOrder };
}

/** Conjunto de estados aplicable a una tarea, dado su scope resuelto (research.md D2). */
export async function loadApplicableStatusSet(
  workId: string | null,
  homeSectorId: string | null,
  execSectorIds: readonly string[],
  db: DbClient = prisma,
): Promise<TaskStatusRef[]> {
  const scope = await resolveStatusScope(workId, homeSectorId, execSectorIds, db);
  let candidates = await fetchStatusCandidates(scope, db);
  let applicable = resolveApplicableStatusSet(scope, candidates);
  if (applicable.length > 0) return applicable;

  await ensureDefaultStatusesForScope(scope, db);
  candidates = await fetchStatusCandidates(scope, db);
  applicable = resolveApplicableStatusSet(scope, candidates);
  return applicable;
}

export function scopeOf(entity: { groupId: string | null; ownerId: string | null }): Scope {
  return { groupId: entity.groupId, ownerId: entity.ownerId };
}

function scopeWithPublic(entity: {
  groupId: string | null;
  ownerId: string | null;
  group?: Pick<Group, "publicRead"> | null;
}): Scope {
  return {
    groupId: entity.groupId,
    ownerId: entity.ownerId,
    groupPublicRead: entity.group?.publicRead ?? false,
  };
}

/**
 * objetivos: recibe solo lo que usa (proyecto, sector home y vínculos) para
 * que un listado con un include propio sin `objective` (p. ej. la búsqueda
 * del MCP) pueda armar el TaskRef sin cargar el objetivo.
 */
export async function toTaskRef(
  task: Pick<TaskWithLinks, "workId" | "sectorId"> & {
    links: Pick<TaskWithLinks["links"][number], "type" | "targetType" | "sectorId" | "userId">[];
  },
): Promise<TaskRef> {
  const work = task.workId
    ? await prisma.work.findUnique({ where: { id: task.workId }, include: { group: true } })
    : null;

  // Los sectores recuperan ámbito propio (feature 046): el motor de permisos necesita
  // SectorRef completos ({id, groupId, ownerId, groupPublicRead}) para access()/accessSector().
  const linkSectorIds = (type: "EXEC" | "REF"): string[] =>
    task.links
      .filter((l) => l.type === type && l.targetType === "SECTOR" && l.sectorId)
      .map((l) => l.sectorId as string);

  const execIds = linkSectorIds("EXEC");
  const refIds = linkSectorIds("REF");
  const allSectorIds = [
    ...new Set([...(task.sectorId ? [task.sectorId] : []), ...execIds, ...refIds]),
  ];
  const sectors = allSectorIds.length
    ? await prisma.sector.findMany({
        where: { id: { in: allSectorIds } },
        include: { group: { select: { publicRead: true } } },
      })
    : [];
  const sectorRefById = new Map<string, SectorRef>(
    sectors.map((s) => [s.id, { id: s.id, ...scopeWithPublic(s) }]),
  );
  const toRefs = (ids: string[]): SectorRef[] =>
    ids.map((id) => sectorRefById.get(id)).filter((s): s is SectorRef => s !== undefined);

  return {
    workScope: work ? scopeWithPublic(work) : null,
    homeSector: task.sectorId ? (sectorRefById.get(task.sectorId) ?? null) : null,
    execSectors: toRefs(execIds),
    refSectors: toRefs(refIds),
    refUserIds: new Set(
      task.links
        .filter((l) => l.type === "REF" && l.targetType === "USER" && l.userId)
        .map((l) => l.userId as string),
    ),
  };
}

interface ResolveInput {
  rawText: string;
  contextWorkId?: string;
  contextSectorId?: string;
  /** Subtarea (un solo nivel): id de la tarea padre de la que cuelga. */
  parentId?: string;
  /**
   * objetivos: alta de una tarea raíz dentro de un objetivo. Solo cuenta en
   * `saveTask` al CREAR sin padre (una hija hereda el objetivo del padre y una
   * edición conserva el suyo; para cambiarla de sección está
   * `setTaskObjective`). `resolveTask` la ignora.
   */
  contextObjectiveId?: string;
}

interface Resolved {
  displayText: string;
  workId: string | null;
  homeSectorId: string | null;
  execSectorIds: string[];
  refSectorIds: string[];
  refUserIds: string[];
  labels: { keyId: string; valueId: string }[];
}

/**
 * Resuelve el texto crudo a entidades. Reglas:
 * - `/` explícito gana sobre el contexto (FR-007); requiere canAddress (FR-038).
 * - `#`/`@` resuelven dentro del ámbito de la tarea; `@` puede ser sector o usuario (FR-041).
 * - Nombres inexistentes → conflict 409 { unresolvedTags } (FR-009).
 * - Tarea creada desde un sector lleva EXEC a ese sector (FR-038).
 */
export async function resolveTask(ctx: UserContext, input: ResolveInput): Promise<Resolved> {
  const { displayText, tags } = parseTags(input.rawText);
  const grouped = tagsBySymbol(tags);
  const unresolved: { symbol: string; name: string }[] = [];

  const contextSector = input.contextSectorId
    ? await prisma.sector.findUnique({ where: { id: input.contextSectorId } })
    : null;
  if (input.contextSectorId && !contextSector) throw notFound("Sector no encontrado");

  const contextWork = input.contextWorkId
    ? await prisma.work.findUnique({
        where: { id: input.contextWorkId },
        include: { group: { select: { publicRead: true } } },
      })
    : null;
  if (input.contextWorkId && !contextWork) throw notFound("Trabajo no encontrado");

  // Ámbito de referencia para resolver `/trabajo` y `$etiqueta`: el del contexto donde
  // se escribe. Los sectores ya no tienen ámbito propio (catálogo global, feature 044),
  // así que un contexto de sector cae al ámbito personal del usuario.
  const contextScope: Scope = contextWork
    ? scopeOf(contextWork)
    : { groupId: null, ownerId: ctx.id };

  const scopeWhere =
    contextScope.groupId !== null
      ? { groupId: contextScope.groupId }
      : { ownerId: contextScope.ownerId ?? ctx.id };

  // --- `/trabajo`: destino explícito gana al contexto ---
  let workId: string | null = contextWork?.id ?? null;
  const workName = grouped["/"][0];
  if (workName) {
    // objetivos (higiene de plantillas): una plantilla no es destino de `/`
    // (antes se podía mandar una tarea a una plantilla escribiendo
    // `/Plantilla` desde un sector o el dashboard). Excepción: la plantilla
    // de contexto, para que editar dentro de ella una tarea cuyo texto la
    // nombra no dé 409. Mover por texto de la plantilla A a la B deja de
    // andar (409 `unresolvedTags`), a propósito.
    const candidates = await prisma.work.findMany({
      where: {
        ...scopeWhere,
        status: "ACTIVE",
        OR: [NOT_TEMPLATE_WORK, ...(contextWork ? [{ id: contextWork.id }] : [])],
      },
    });
    const target = matchByTag(workName, candidates, (w) => w.name);
    // Un proyecto que no se ve responde igual que uno inexistente. El propio de
    // la tarea no es secreto para quien la edita: sigue dando el 403 de abajo.
    // Los candidatos comparten el ámbito del contexto: alcanza con evaluar ese.
    const hidden =
      contextWork !== null &&
      target?.id !== contextWork.id &&
      access(ctx, scopeWithPublic(contextWork)) === "none";
    if (!target || hidden) {
      unresolved.push({ symbol: "/", name: workName });
    } else if (!canAddress(ctx, scopeOf(target))) {
      throw forbidden(`No podés direccionar tareas hacia "${target.name}"`);
    } else {
      workId = target.id;
    }
  }

  // --- `#sector`/`@sector`: los sectores recuperan ámbito propio (feature 046), así que
  // el nombre puede repetirse entre ámbitos. Se resuelve por prioridad de ámbito (FR-008):
  // (1) grupo del contexto/trabajo actual, (2) sector personal del usuario, (3) sector Global.
  // El "grupo del contexto" se toma igual que el resto de la función: contextScope.groupId
  // (groupId del trabajo de contexto, o null si el contexto es personal/sector). ---
  const sectors = await prisma.sector.findMany();
  const findSector = (name: string): Sector | null => {
    const matchIn = (predicate: (s: Sector) => boolean) =>
      matchByTag(name, sectors.filter(predicate), (s) => s.name);
    if (contextScope.groupId !== null) {
      const group = matchIn((s) => s.groupId === contextScope.groupId);
      if (group) return group;
    }
    const personal = matchIn((s) => s.ownerId === ctx.id);
    if (personal) return personal;
    return matchIn((s) => s.groupId === null && s.ownerId === null);
  };

  const execSectorIds = new Set<string>();
  for (const name of grouped["#"]) {
    const s = findSector(name);
    if (!s) unresolved.push({ symbol: "#", name });
    else execSectorIds.add(s.id);
  }
  // Tarea escrita desde un sector: EXEC al sector actual (FR-038)
  if (contextSector) execSectorIds.add(contextSector.id);

  // --- `@referencia`: sector o usuario (FR-041) ---
  const refSectorIds = new Set<string>();
  const refUserIds = new Set<string>();
  if (grouped["@"].length > 0) {
    // Feature 059 (FR-006): allowlist positiva de roles internos. Antes era la
    // lista negra `{ not: "READER" }`, que dejaba entrar a todo rol futuro —un
    // cliente externo habría sido mencionable con @ y la regla 8 le habría dado
    // lectura de esa tarea.
    const users = await prisma.user.findMany({
      where: { globalRole: { in: ["SUPERADMIN", "MEMBER"] } },
    });
    for (const name of grouped["@"]) {
      const s = findSector(name);
      if (s) {
        refSectorIds.add(s.id);
        continue;
      }
      const u = users.find(
        (x) => tagMatchesName(name, x.name) || tagMatchesName(name, x.email.split("@")[0]),
      );
      if (u) refUserIds.add(u.id);
      else unresolved.push({ symbol: "@", name });
    }
  }

  // --- `$etiqueta`: valor de etiqueta del ámbito de la tarea (globales + grupo) ---
  const labelsByKey = new Map<string, string>();
  if (grouped["$"].length > 0) {
    // Disponibilidad (feature 031): globales + las del grupo del ámbito de la tarea.
    // Mismo where que GET /api/labels (globales + grupo, sin personales acá).
    const values = await prisma.labelValue.findMany({
      where: {
        key: {
          OR: [
            { groupId: null, ownerId: null },
            ...(contextScope.groupId !== null
              ? [{ groupId: contextScope.groupId, ownerId: null }]
              : []),
          ],
        },
      },
      include: { key: true },
    });
    for (const name of grouped["$"]) {
      const matches = values.filter((v) => tagMatchesName(name, v.name));
      // Nombre presente en >1 clave → ambigüedad: mismo camino que un tag sin resolver.
      const keyIds = new Set(matches.map((v) => v.keyId));
      if (matches.length === 0 || keyIds.size > 1) {
        unresolved.push({ symbol: "$", name });
        continue;
      }
      // Match único (una sola clave): resuelto. Un valor por clave, determinístico.
      const value = matches[0];
      labelsByKey.set(value.keyId, value.id);
    }
  }

  if (unresolved.length > 0) {
    throw conflict("Hay etiquetas que no coinciden con nada existente", {
      unresolvedTags: unresolved,
    });
  }

  // Sin trabajo: queda como tarea suelta del sector de contexto (edge case spec)
  const homeSectorId = workId ? null : (contextSector?.id ?? null);
  if (!workId && !homeSectorId) {
    throw conflict("La tarea necesita un trabajo (/) o crearse dentro de un sector");
  }

  return {
    displayText,
    workId,
    homeSectorId,
    execSectorIds: [...execSectorIds],
    refSectorIds: [...refSectorIds],
    refUserIds: [...refUserIds],
    labels: [...labelsByKey].map(([keyId, valueId]) => ({ keyId, valueId })),
  };
}

interface EditMeta {
  /** Usuario que hizo la edición de texto (FR-401). */
  lastEditedById: string;
  /** Marca adoptedAt=now si corresponde (edición desde proyecto de tarea de origen SECTOR sin adoptar). */
  adopt?: boolean;
}

/**
 * Posición de inserción dentro del scope: las subtareas se ordenan entre ellas
 * (por parentId), no junto a las tareas raíz del proyecto (feature 052 + subtareas).
 *
 * Exportada (revisión final, hallazgo Importante 4) para que `setTaskParent`
 * la use al mover/promover una tarea: sin recalcular, la tarea conservaba la
 * posición de su ámbito anterior (arbitraria entre sus nuevas hermanas, o al
 * tope de la lista del proyecto al promoverla).
 *
 * objetivos: las raíces de un proyecto se ordenan por sección — las generales
 * (`objectiveId: null`) y cada objetivo son ámbitos distintos
 * (`rootScopeWhere`), así que una tarea nueva de un objetivo va al final de
 * ESE objetivo y no detrás de todas las raíces del proyecto. `db` permite
 * llamarla dentro de una transacción.
 */
export async function nextPosition(
  workId: string | null,
  homeSectorId: string | null,
  parentId: string | null,
  objectiveId: string | null = null,
  db: DbClient = prisma,
): Promise<number> {
  const where = parentId
    ? { parentId }
    : workId
      ? rootScopeWhere(workId, objectiveId)
      : { workId: null, sectorId: homeSectorId, parentId: null };
  const result = await db.task.aggregate({ where, _max: { position: true } });
  return (result._max.position ?? -1) + 1;
}

/**
 * objetivos: ámbito de orden de las tareas raíz de un proyecto — las
 * generales (`objectiveId: null`) o las de un objetivo. Lo comparten
 * `nextPosition`, `reorderTasks` y los servicios de objetivos.
 */
export function rootScopeWhere(workId: string, objectiveId: string | null) {
  return { workId, objectiveId, parentId: null };
}

/** Lo mínimo de una tarea que necesita `setTaskParent` (revisión final, hallazgo Importante 5). */
interface TaskForReparent {
  id: string;
  workId: string | null;
  sectorId: string | null;
  /** objetivos: sección actual de la tarea (null = general o suelta de sector). */
  objectiveId: string | null;
  links: readonly { type: "EXEC" | "REF"; sectorId: string | null }[];
}

/**
 * Núcleo compartido de "colgar una tarea de otro padre, o promoverla a tarea
 * independiente" (revisión final, hallazgo Importante 5): antes vivía
 * duplicado, copia literal, en `PATCH /api/tasks/[id]` y en el MCP
 * `task.setParent` (~50 líneas cada uno) — el próximo cambio de regla hubiera
 * habido que hacerlo en los dos lugares. Ahora los dos llaman a esto.
 *
 * A propósito NO hace el fetch de la tarea, el gate de permisos (`canToggle`),
 * la doble sincronización del espejo (`syncParentStatus` del ex-padre y del
 * padre nuevo) ni el `emit`: esas cuatro cosas ya eran idénticas en los dos
 * llamadores (2-3 líneas cada una, plomería genérica de cualquier mutación de
 * tarea, no una regla propia de "mover bajo otro padre") y encima cada
 * llamador ya tenía la tarea/ctx en la mano — repetirlas ahí es más simple y
 * más barato que hacer que este núcleo las vuelva a resolver.
 *
 * Reglas (mismas que documenta el spec): un solo nivel de anidado (el destino
 * no puede ser a su vez una subtarea), misma pertenencia (proyecto o sector
 * home) que el padre nuevo, la tarea que se mueve no puede arrastrar hijas
 * propias abiertas, y si no tiene ningún EXEC propio hereda los del nuevo
 * padre (delegación explícita si ya tenía uno). Recalcula `position` dentro
 * del nuevo ámbito de hermanas (hallazgo Importante 4): entre las hijas del
 * padre nuevo, o al final de las tareas raíz del proyecto/sector al promover.
 *
 * objetivos:
 * - Una hija vive en el objetivo de su padre: al colgarla hereda
 *   `parent.objectiveId`; al promoverla conserva el suyo y va al final de las
 *   raíces de ESE objetivo (o de las generales).
 * - Si el objetivo cambia (anidar bajo un padre de otra sección) exige operar
 *   el proyecto, igual que "Mover tarea de sección" (crítica I5): el
 *   `canToggle` de los llamadores alcanza a quien opera solo un sector de la
 *   tarea, y eso no le da permiso para reorganizar el proyecto.
 * - Cuenta TODAS las hijas de la tarea que se mueve, no solo las abiertas: con
 *   hijas FINAL quedaban dos niveles de anidado y, con objetivos, hijas en
 *   otra sección que la de su padre.
 */
export async function setTaskParent(
  ctx: UserContext,
  task: TaskForReparent,
  nextParentId: string | null,
): Promise<TaskWithLinks> {
  let inheritedLinksData: { type: "EXEC"; targetType: "SECTOR"; targetId: string; sectorId: string }[] = [];
  // Promover conserva la sección; colgar la toma del padre (abajo).
  const currentObjectiveId = task.objectiveId ?? null;
  let nextObjectiveId = currentObjectiveId;

  if (nextParentId) {
    if (nextParentId === task.id) throw badRequest("Una tarea no puede colgar de sí misma");

    const parent = await prisma.task.findUnique({ where: { id: nextParentId }, include: { links: true } });
    if (!parent) throw notFound("Tarea padre no encontrada");
    // El padre también cambia (espejo de estado): hay que verlo y operarlo.
    const parentRef = await toTaskRef(parent);
    if (taskAccess(ctx, parentRef) === "none") throw notFound("Tarea padre no encontrada");
    if (!canToggle(ctx, parentRef)) throw forbidden();

    // Un solo nivel de anidado: el destino no puede ser a su vez una subtarea.
    if (parent.parentId) throw badRequest("Una subtarea no puede tener subtareas");

    // Misma pertenencia que el padre (proyecto o sector home).
    if (parent.workId !== task.workId || parent.sectorId !== task.sectorId) {
      throw badRequest("La subtarea tiene que pertenecer al mismo proyecto o sector que el padre");
    }

    // La tarea que se mueve no puede arrastrar hijas propias (evita 2 niveles),
    // ni siquiera terminadas (ver comentario de arriba).
    const children = await prisma.task.count({ where: { parentId: task.id } });
    if (children > 0) {
      throw badRequest("Sacá primero las subtareas de esta tarea antes de moverla");
    }

    nextObjectiveId = parent.objectiveId ?? null;

    const ownExecLinks = task.links.filter((l) => l.type === "EXEC");
    if (ownExecLinks.length === 0) {
      const parentExecLinks = await prisma.taskLink.findMany({
        where: { taskId: nextParentId, type: "EXEC" },
        select: { sectorId: true },
      });
      inheritedLinksData = parentExecLinks
        .filter((l): l is { sectorId: string } => l.sectorId != null)
        .map((l) => ({ type: "EXEC" as const, targetType: "SECTOR" as const, targetId: l.sectorId, sectorId: l.sectorId }));
    }
  }

  // Sin proyecto no hay objetivos: una tarea suelta de sector nunca cambia de sección.
  if (nextObjectiveId !== currentObjectiveId && task.workId) {
    await requireWorkAccess(ctx, task.workId, "operate");
  }

  const position = await nextPosition(task.workId, task.sectorId, nextParentId, nextObjectiveId);

  return prisma.task.update({
    where: { id: task.id },
    data: {
      parentId: nextParentId,
      objectiveId: nextObjectiveId,
      position,
      ...(inheritedLinksData.length > 0 ? { links: { create: inheritedLinksData } } : {}),
    },
    include: taskWithLinksInclude,
  });
}

/**
 * Núcleo común de reorder (Tarea 10, hallazgo de revisión #2): `reorderTasks`
 * (feature 052, ámbito `workId`) y `reorderSubtasks` (ámbito `parentId`)
 * comparten el mismo algoritmo — valida que `orderedTaskIds` coincide
 * EXACTAMENTE con las tareas que matchean `where` (mismo tamaño, mismos IDs,
 * sin duplicados) y, si no, lanza `TASK_SET_CHANGED` (409) SIN aplicar ningún
 * cambio; si coincide, renumera de forma total y densa (`position = índice`)
 * dentro de la transacción `tx`. `entityLabel` solo cambia el sustantivo del
 * mensaje de error ("tareas" / "subtareas") para no perder ese detalle al
 * factorizar.
 */
async function reorderTaskSet(
  tx: Prisma.TransactionClient,
  where: Prisma.TaskWhereInput,
  orderedTaskIds: string[],
  entityLabel: string,
): Promise<void> {
  const current = await tx.task.findMany({ where, select: { id: true } });

  // objetivos: la comparación vive en `sameIdSet` (la comparte el reorder de objetivos).
  if (!sameIdSet(current.map((t) => t.id), orderedTaskIds)) {
    throw new ApiError(
      409,
      "TASK_SET_CHANGED",
      `El conjunto de ${entityLabel} cambió mientras reordenabas; recargá y volvé a intentar`,
    );
  }

  await Promise.all(
    orderedTaskIds.map((id, index) => tx.task.update({ where: { id }, data: { position: index } })),
  );
}

/**
 * Reordena manualmente las tareas de un Trabajo (feature 052, FR-001/FR-003).
 *
 * Recibe la lista COMPLETA y ordenada de `taskId` del Trabajo y reasigna
 * `position = índice` (0..N-1) a cada tarea dentro de una única transacción
 * (renumeración densa, research.md §1). Valida que `orderedTaskIds` coincide
 * EXACTAMENTE con las tareas actuales de `workId` (mismo tamaño, mismos IDs, sin
 * duplicados): si difiere — p. ej. se creó o borró una tarea durante el drag —
 * lanza `TASK_SET_CHANGED` (409) SIN aplicar ningún cambio. El endpoint (T003)
 * mapea este error a HTTP 409. La reasignación es total, no incremental: no se
 * asume nada del `position` anterior (FR-006: `nextPosition()` sigue devolviendo
 * `max + 1` intacto tras reordenar).
 */
export async function reorderTasks(
  workId: string,
  orderedTaskIds: string[],
  objectiveId: string | null = null,
): Promise<void> {
  // 062-subtareas (hallazgo Crítico de revisión): las hijas heredan `workId`
  // del padre, así que acotar solo por `workId` las incluía en el conjunto
  // esperado — la UI (works/[id]/route.ts) solo manda las raíces, y el
  // conjunto nunca coincidía: TASK_SET_CHANGED en cada arrastre. `parentId:
  // null` deja el ámbito acotado a las tareas raíz del proyecto, igual que
  // `reorderSubtasks` lo acota a `parentId` para las hijas de un padre.
  //
  // objetivos: el ámbito es además UNA sección (`rootScopeWhere`) — las
  // generales (`objectiveId` null, el default de siempre) o las de un
  // objetivo. Sin esto, con objetivos el conjunto de raíces del proyecto
  // mezclaba secciones y cada arrastre salía TASK_SET_CHANGED. El objetivo se
  // valida dentro de la misma transacción: uno inexistente o de otro proyecto
  // es 404 (no filtra si existe en otro lado).
  await prisma.$transaction(async (tx) => {
    if (objectiveId) {
      const objective = await tx.objective.findUnique({
        where: { id: objectiveId },
        select: { workId: true },
      });
      if (!objective || objective.workId !== workId) throw notFound("Objetivo no encontrado");
    }
    await reorderTaskSet(tx, rootScopeWhere(workId, objectiveId), orderedTaskIds, "tareas");
  });
}

/**
 * Reordena manualmente las subtareas de una tarea padre (Tarea 10): mismo
 * contrato que `reorderTasks`, pero acotado a `parentId` en vez de `workId`
 * (las hijas se ordenan entre ellas, `nextPosition` ya las separa de las
 * tareas raíz). Recibe la lista COMPLETA y ordenada de `taskId` de las hijas
 * y reasigna `position = índice` dentro de una única transacción. Si
 * `orderedTaskIds` no coincide EXACTAMENTE con las hijas actuales (mismo
 * tamaño, mismos IDs, sin duplicados), lanza `TASK_SET_CHANGED` (409) SIN
 * aplicar ningún cambio.
 */
export async function reorderSubtasks(parentId: string, orderedTaskIds: string[]): Promise<void> {
  await prisma.$transaction((tx) => reorderTaskSet(tx, { parentId }, orderedTaskIds, "subtareas"));
}

/** 404 si el contexto no existe o no se ve; 403 si solo se lee; 409 si el proyecto está archivado. */
async function requireOperableContext(ctx: UserContext, input: ResolveInput): Promise<void> {
  if (input.contextWorkId) await requireWorkAccess(ctx, input.contextWorkId, "operate");
  if (input.contextSectorId) await requireOperableSector(ctx, input.contextSectorId);
}

/** 404 si el sector no existe o no se ve; 403 si solo se lee. */
export async function requireOperableSector(ctx: UserContext, sectorId: string): Promise<void> {
  const sector = await prisma.sector.findUnique({
    where: { id: sectorId },
    include: { group: { select: { publicRead: true } } },
  });
  if (!sector) throw notFound("Sector no encontrado");
  const level = accessSector(ctx, {
    id: sector.id,
    groupId: sector.groupId,
    ownerId: sector.ownerId,
    groupPublicRead: sector.group?.publicRead ?? false,
  });
  if (level === "none") throw notFound("Sector no encontrado");
  if (level !== "operate") throw forbidden("Solo lectura en este sector");
}

export async function saveTask(
  ctx: UserContext,
  input: ResolveInput & { taskId?: string; editMeta?: EditMeta },
): Promise<TaskWithLinks> {
  // Subtarea (un solo nivel): hereda proyecto y sector home del padre, y no puede
  // moverse a otro proyecto por texto — `/trabajo` en una hija se rechaza.
  //
  // Ruling 2026-08-29 (revisión Tarea 11): si la hija no declara NINGÚN
  // #sector propio, hereda los EXEC del padre. Sin esto, el caso por defecto
  // (padre de proyecto con EXEC a un sector, hija sin # propio) deja un
  // pendiente invisible: el padre es contenedor y no suma (regla de
  // contenedor), y la hija tampoco aparece en ningún sector porque nunca tuvo
  // vínculo propio. Si la hija SÍ declara uno o varios #sector, esos valen
  // (delegación explícita) y no se agregan los del padre.
  //
  // Hallazgo Importante B (revisión Tarea 11): la herencia vivía SOLO cuando
  // el llamador mandaba `parentId` explícito — que pasa al crear, pero NO al
  // editar el texto de una hija ya existente (ni desde /api/tasks/[id] ni
  // desde el MCP), y el `update` reconstruye los links desde cero. Resultado:
  // la primera edición de texto sin `#` borraba el EXEC heredado en silencio.
  // Arreglo centralizado acá (no en cada llamador): si es una edición
  // (`input.taskId`) y no vino `parentId` explícito, se resuelve el padre
  // ACTUAL de la tarea desde la base — así cualquier editor (UI, MCP, uno
  // futuro) conserva la herencia sin tener que acordarse de mandar `parentId`.
  //
  // objetivos: en una edición se lee UNA sola vez lo actual de la tarea
  // (padre, proyecto, objetivo y estado) — antes eran dos lecturas (padre acá
  // y estado más abajo). El proyecto y el objetivo actuales deciden si la
  // edición muda la tarea de proyecto (ver `workChanged`).
  const current = input.taskId
    ? await prisma.task.findUnique({
        where: { id: input.taskId },
        select: {
          parentId: true,
          workId: true,
          objectiveId: true,
          status: { select: { id: true, type: true } },
        },
      })
    : null;
  if (input.taskId && !current) throw notFound("Tarea no encontrada");

  let resolvedParentId = input.parentId;
  if (current && resolvedParentId === undefined) {
    resolvedParentId = current.parentId ?? undefined;
  }

  let inheritedExecSectorIds: string[] = [];
  // objetivos: una hija vive en el objetivo de su padre (se ignora `contextObjectiveId`).
  let inheritedObjectiveId: string | null = null;
  if (resolvedParentId) {
    const parent = await prisma.task.findUnique({
      where: { id: resolvedParentId },
      include: { links: { where: { type: "EXEC" } } },
    });
    if (!parent) throw notFound("Tarea padre no encontrada");
    if (parent.parentId) throw new ApiError(400, "SUBTASK_DEPTH", "Una subtarea no puede tener subtareas");
    input = {
      ...input,
      contextWorkId: parent.workId ?? undefined,
      contextSectorId: parent.workId ? undefined : (parent.sectorId ?? undefined),
    };

    // La hija no puede mudarse de proyecto por texto: `/trabajo` en una subtarea
    // se rechaza en vez de ignorarse en silencio (Principio II).
    const { tags } = parseTags(input.rawText);
    if (tags.some((t) => t.symbol === "/")) {
      throw new ApiError(400, "SUBTASK_WORK_TAG", "Una subtarea vive en el proyecto de su tarea padre: sacá el /proyecto del texto");
    }

    if (!tags.some((t) => t.symbol === "#")) {
      inheritedExecSectorIds = parent.links
        .map((l) => l.sectorId)
        .filter((id): id is string => id != null);
    }

    inheritedObjectiveId = parent.objectiveId ?? null;
  }

  // objetivos: alta de una tarea raíz dentro de un objetivo. El objetivo fija
  // el proyecto de contexto; si además vino `contextWorkId`, tienen que
  // coincidir. Exige OPERAR el proyecto (crítica B6): hasta acá `saveTask` no
  // miraba acceso sobre `contextWorkId` —cualquiera con el id creaba tareas en
  // cualquier proyecto—; con objetivos se corta al menos en la vía nueva, con
  // el mismo gate que el resto de las mutaciones de objetivos (404 sin
  // acceso, 403 si solo lee, 409 si el proyecto está archivado).
  let contextObjective: { id: string; workId: string } | null = null;
  if (!current && !resolvedParentId && input.contextObjectiveId) {
    contextObjective = await prisma.objective.findUnique({
      where: { id: input.contextObjectiveId },
      select: { id: true, workId: true },
    });
    if (!contextObjective) throw notFound("Objetivo no encontrado");
    await requireWorkAccess(ctx, contextObjective.workId, "operate");
    if (input.contextWorkId && input.contextWorkId !== contextObjective.workId) {
      throw new ApiError(400, "OBJECTIVE_WORK_MISMATCH", "El objetivo no pertenece a ese proyecto");
    }
    input = { ...input, contextWorkId: contextObjective.workId };
  }

  // Alta: exige OPERAR donde nace la tarea (una subtarea ya tomó arriba el
  // contexto de su padre). Sin esto, cualquier MEMBER creaba tareas en
  // proyectos y sectores ajenos con solo conocer el id (QA10).
  if (!current) await requireOperableContext(ctx, input);

  const resolved = await resolveTask(ctx, input);

  // objetivos: sección de la tarea después de guardar.
  // - Edición: conserva su objetivo, salvo que el texto la mude de proyecto
  //   (`/Otro`): un objetivo es de UN proyecto, así que queda general en el
  //   destino (y sus hijas se mudan con ella, ver `moveSubtasksWithParent`).
  // - Alta de hija: el objetivo del padre.
  // - Alta raíz: el de contexto, salvo que un `/Otro` explícito la mande a
  //   otro proyecto — ahí también queda general.
  const workChanged = current !== null && resolved.workId !== current.workId;
  const objectiveId = current
    ? workChanged
      ? null
      : (current.objectiveId ?? null)
    : resolvedParentId
      ? inheritedObjectiveId
      : contextObjective && resolved.workId === contextObjective.workId
        ? contextObjective.id
        : null;

  const parsedDates = parseDates(input.rawText);
  const dueDate = parsedDates[0]?.iso ? new Date(parsedDates[0].iso) : null;

  // Unión con los EXEC heredados del padre (ver comentario arriba); Set porque
  // el auto-EXEC al sector de contexto (FR-038) puede coincidir con uno heredado.
  const execSectorIds = [...new Set([...resolved.execSectorIds, ...inheritedExecSectorIds])];

  const linksData = [
    ...execSectorIds.map((sectorId) => ({
      type: "EXEC" as const,
      targetType: "SECTOR" as const,
      targetId: sectorId,
      sectorId,
    })),
    ...resolved.refSectorIds.map((sectorId) => ({
      type: "REF" as const,
      targetType: "SECTOR" as const,
      targetId: sectorId,
      sectorId,
    })),
    ...resolved.refUserIds.map((userId) => ({
      type: "REF" as const,
      targetType: "USER" as const,
      targetId: userId,
      userId,
    })),
  ];

  const labelsData = resolved.labels.map(({ keyId, valueId }) => ({ keyId, valueId }));

  const applicableSet = await loadApplicableStatusSet(
    resolved.workId,
    resolved.homeSectorId,
    execSectorIds,
  );

  // Al editar: si el sector/trabajo cambió de forma que el estado actual ya no
  // pertenece al conjunto aplicable, reasignar por tipo (FR-015). Al crear: el
  // primer estado IN_PROGRESS del conjunto (FR-009).
  let statusId: string;
  let previousStatusId: string | null = null;
  if (current) {
    previousStatusId = current.status.id;
    statusId = reassignOnSectorChange(
      { ...current.status, name: "", color: "", sortOrder: 0, groupId: null, ownerId: null, sectorId: null },
      applicableSet,
    ).id;
  } else {
    statusId = initialStatus(applicableSet).id;
  }

  const task = input.taskId
    ? await prisma.task.update({
        where: { id: input.taskId },
        data: {
          rawText: input.rawText,
          displayText: resolved.displayText,
          workId: resolved.workId,
          sectorId: resolved.homeSectorId,
          statusId,
          dueDate,
          links: { deleteMany: {}, create: linksData },
          // Reconciliación (US3/FR-005/FR-007): se borran TODOS los TaskLabel de la
          // tarea y se recrean solo los resueltos del texto nuevo. Si se quitó un
          // $tag, su TaskLabel no vuelve a crearse (queda eliminado). Si se cambió
          // el valor de una clave (ej. $Alta → $Baja), resolveTask ya dedupeó por
          // keyId (Map, un valor por clave: @@id([taskId, keyId])), así que acá se
          // crea un único TaskLabel con el valor nuevo para esa clave.
          labels: { deleteMany: {}, create: labelsData },
          ...(input.editMeta && {
            lastEditedById: input.editMeta.lastEditedById,
            lastEditedAt: new Date(),
            ...(input.editMeta.adopt && { adoptedAt: new Date() }),
          }),
          // objetivos: al mudarse de proyecto queda general en el destino y va
          // al final de ESA sección (antes conservaba la posición del proyecto
          // viejo, arbitraria entre sus nuevas hermanas). Sin mudanza no se
          // toca: la tarea conserva su objetivo y su lugar.
          ...(workChanged && {
            objectiveId: null,
            position: await nextPosition(
              resolved.workId,
              resolved.homeSectorId,
              resolvedParentId ?? null,
              null,
            ),
          }),
        },
        include: taskWithLinksInclude,
      })
    : await prisma.task.create({
        data: {
          rawText: input.rawText,
          displayText: resolved.displayText,
          workId: resolved.workId,
          sectorId: resolved.homeSectorId,
          statusId,
          dueDate,
          creatorId: ctx.id,
          // Propiedad de edición (FR-401): origen según contexto de creación.
          originType: input.contextWorkId ? "WORK" : "SECTOR",
          originSectorId: input.contextWorkId ? null : (input.contextSectorId ?? null),
          parentId: input.parentId ?? null,
          objectiveId,
          links: { create: linksData },
          labels: { create: labelsData },
          position: await nextPosition(
            resolved.workId,
            resolved.homeSectorId,
            input.parentId ?? null,
            objectiveId,
          ),
        },
        include: taskWithLinksInclude,
      });

  // Historial de estado (US4, FR-019): registrar el cambio si es una tarea nueva
  // (fromStatusId null) o si el estado efectivamente cambió al editar.
  if (!input.taskId || previousStatusId !== statusId) {
    await prisma.taskStatusChange.create({
      data: {
        taskId: task.id,
        fromStatusId: previousStatusId,
        toStatusId: statusId,
        changedById: ctx.id,
      },
    });
  }

  // objetivos: las hijas se mudan de proyecto con su padre. Antes quedaban
  // abandonadas en el proyecto viejo, colgando de un padre de otro proyecto.
  const movedChildSectorIds = workChanged
    ? await moveSubtasksWithParent(task.id, resolved.workId, resolved.homeSectorId, ctx.id)
    : [];

  emit({
    type: "task-changed",
    taskId: task.id,
    workId: task.workId,
    sectorIds: [
      ...new Set([
        ...execSectorIds,
        ...resolved.refSectorIds,
        ...(resolved.homeSectorId ? [resolved.homeSectorId] : []),
        ...movedChildSectorIds,
      ]),
    ],
  });
  // El `task-changed` lleva el proyecto NUEVO: el viejo se entera por acá
  // para sacar la tarea (y sus hijas) de su lista.
  if (workChanged && current?.workId) emit({ type: "work-changed", workId: current.workId });

  // Una hija nueva puede reabrir a un padre que ya estaba finalizado (Tarea 5).
  if (input.parentId) await syncParentStatus(input.parentId, ctx.id);

  return task;
}

/**
 * objetivos: muda las hijas de `parentId` al proyecto/sector home de su padre
 * cuando una edición de texto (`/Otro`) muda al padre (crítica F4). Cada hija:
 * - toma `workId` y `sectorId` del padre y queda sin objetivo (general en el
 *   destino, igual que el padre); conserva `parentId` y `position`, que son
 *   de su ámbito de hermanas;
 * - reasigna el estado si el actual no pertenece al conjunto aplicable del
 *   destino (FR-015, misma regla que `saveTask`) y lo registra en el historial.
 * Después sincroniza el espejo del padre (un estado reasignado puede
 * cambiarlo). Devuelve los sectores de las hijas para el `task-changed`: una
 * hija delegada a otro sector también tiene que desaparecer de esa vista.
 */
async function moveSubtasksWithParent(
  parentId: string,
  workId: string | null,
  homeSectorId: string | null,
  actorId: string,
): Promise<string[]> {
  const children = await prisma.task.findMany({
    where: { parentId },
    include: { links: true, status: true },
  });
  if (children.length === 0) return [];

  const sectorIds = new Set<string>();
  for (const child of children) {
    const applicable = await loadApplicableStatusSet(workId, homeSectorId, execSectorIdsOf(child.links));
    const statusId = reassignOnSectorChange(child.status, applicable).id;
    await prisma.task.update({
      where: { id: child.id },
      data: { workId, sectorId: homeSectorId, objectiveId: null, statusId },
    });
    if (statusId !== child.statusId) {
      await prisma.taskStatusChange.create({
        data: { taskId: child.id, fromStatusId: child.statusId, toStatusId: statusId, changedById: actorId },
      });
    }
    for (const link of child.links) if (link.sectorId) sectorIds.add(link.sectorId);
  }

  await syncParentStatus(parentId, actorId);
  return [...sectorIds];
}

export async function getTaskOrThrow(taskId: string): Promise<TaskWithLinks> {
  const task = await prisma.task.findUnique({ where: { id: taskId }, include: taskWithLinksInclude });
  if (!task) throw notFound("Tarea no encontrada");
  return task;
}

/** Historial de transiciones de estado de una tarea (US4), más reciente primero. */
export async function getTaskStatusHistory(taskId: string) {
  return prisma.taskStatusChange.findMany({
    where: { taskId },
    include: {
      fromStatus: { select: { id: true, name: true, color: true } },
      toStatus: { select: { id: true, name: true, color: true } },
      changedBy: { select: { id: true, name: true } },
    },
    orderBy: { changedAt: "desc" },
  });
}

/**
 * Cambia el estado de una tarea a cualquier estado del conjunto aplicable
 * (FR-010, sin restricción de orden). Reemplaza al viejo toggleTask() binario.
 */
export async function setTaskStatus(
  ctx: UserContext,
  taskId: string,
  statusId: string,
): Promise<TaskWithLinks> {
  const task = await getTaskOrThrow(taskId);
  const ref = await toTaskRef(task);
  if (!canToggle(ctx, ref)) {
    throw forbidden("No tenés permiso para cambiar el estado de esta tarea");
  }

  const execSectorIds = task.links
    .filter((l) => l.type === "EXEC" && l.sectorId)
    .map((l) => l.sectorId as string);
  const applicableSet = await loadApplicableStatusSet(task.workId, task.sectorId, execSectorIds);
  const newStatus = applicableSet.find((s) => s.id === statusId);
  if (!newStatus) {
    throw conflict("Ese estado no pertenece al conjunto de estados aplicable a esta tarea");
  }

  // El estado FINAL de un padre es derivado (espejo): sólo lo pone syncParentStatus
  // cuando todas las hijas terminaron, nunca un clic manual sobre el padre. El corte
  // es sólo en la frontera FINAL / no-FINAL: moverlo entre estados no-FINAL sigue libre.
  if (newStatus.type === "FINAL") {
    const openChildren = await prisma.task.count({
      where: { parentId: taskId, status: { type: { not: "FINAL" } } },
    });
    if (openChildren > 0) {
      throw new ApiError(
        409,
        "PARENT_HAS_OPEN_SUBTASKS",
        `Faltan ${openChildren} subtarea(s) por finalizar`,
      );
    }
  }

  const previousStatusId = task.statusId;
  const updated = await prisma.task.update({
    where: { id: taskId },
    data: applyStatusChange(newStatus, ctx.id, new Date()),
    include: taskWithLinksInclude,
  });

  if (previousStatusId !== statusId) {
    await prisma.taskStatusChange.create({
      data: { taskId, fromStatusId: previousStatusId, toStatusId: statusId, changedById: ctx.id },
    });
  }

  emit({
    type: "task-changed",
    taskId,
    workId: task.workId,
    sectorIds: task.links.filter((l) => l.sectorId).map((l) => l.sectorId as string),
  });

  // Una hija que cambia de estado puede cerrar (o reabrir) a su padre sin que
  // nadie opere el padre directamente (caso delegación, ver syncParentStatus).
  if (task.parentId) await syncParentStatus(task.parentId, ctx.id);

  return updated;
}

/**
 * Espejo padre ↔ subtareas (ver docs/superpowers/specs/2026-08-28-subtareas-design.md).
 *
 * Se invoca después de CUALQUIER operación sobre una hija: alta, cambio de estado,
 * borrado, mover o promover.
 *
 * NO corre dentro de la transacción de esa operación (revisión final, hallazgo
 * Importante 3: el comentario anterior decía lo contrario, pero ningún llamador
 * le pasa nunca una transacción — todos usan el `db = prisma` de default). Sigue
 * aceptando un `db` de transacción para el día que algún llamador quiera pasarlo,
 * pero hoy nadie lo hace: hacerlo de verdad es una refactorización mayor (envolver
 * cada operación completa en `$transaction`) que quedó afuera del cierre de esta
 * feature — mejora futura. Esto deja abierta una carrera real si dos personas
 * cierran las dos últimas hijas de un mismo padre al mismo tiempo.
 *
 * A propósito NO valida permisos sobre el padre: quien puede completar la hija
 * dispara el cierre del padre aunque no opere el padre (caso delegación). La
 * transición queda registrada en TaskStatusChange con el usuario que la gatilló.
 *
 * Nunca relanza (revisión final, hallazgo Importante 3): la escritura principal
 * que dispara esta llamada ya se aplicó cuando esto corre, así que un fallo acá
 * (p. ej. `deriveParentStatusId` llama a `finalStatus`/`initialStatus`, que
 * lanzan si el conjunto aplicable no tiene ningún estado de ese tipo) no puede
 * convertir un cambio que sí se guardó en un 500 — se captura y se registra, y
 * el padre queda temporalmente desincronizado hasta el próximo trigger.
 */
export async function syncParentStatus(
  parentId: string,
  actorId: string,
  db: DbClient = prisma,
): Promise<void> {
  try {
    const parent = await db.task.findUnique({
      where: { id: parentId },
      include: { status: true, links: true },
    });
    if (!parent) return;

    const children = await db.task.findMany({
      where: { parentId },
      select: { status: { select: { type: true } } },
    });

    const applicableSet = await loadApplicableStatusSet(
      parent.workId,
      parent.sectorId,
      execSectorIdsOf(parent.links),
      db,
    );
    const targetStatusId = deriveParentStatusId(children, parent.status, applicableSet);
    if (!targetStatusId || targetStatusId === parent.statusId) return;

    const target = applicableSet.find((s) => s.id === targetStatusId);
    if (!target) return;

    // Capturado ANTES del update: el padre no queda aislado de la escritura que
    // sigue (mismo objeto en memoria si `db` es un mock de pruebas), así que leer
    // `parent.statusId` después ya daría el valor nuevo.
    const previousStatusId = parent.statusId;

    await db.task.update({
      where: { id: parentId },
      data: applyStatusChange(target, actorId, new Date()),
    });
    await db.taskStatusChange.create({
      data: {
        taskId: parentId,
        fromStatusId: previousStatusId,
        toStatusId: targetStatusId,
        changedById: actorId,
      },
    });

    emit({
      type: "task-changed",
      taskId: parentId,
      workId: parent.workId,
      sectorIds: parent.links.filter((l) => l.sectorId).map((l) => l.sectorId as string),
    });
  } catch (err) {
    console.error("[syncParentStatus] no se pudo sincronizar el estado del padre", parentId, err);
  }
}
