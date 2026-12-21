import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { notFound, withApi } from "@/server/api";
import { requireInternal } from "@/server/guards";
import { getUserContext } from "@/server/user-context";
import { accessSector, canManageMyDay, type UserContext, taskAccess } from "@/lib/domain/permissions";
import { applyTaskFilters, type TaskFilters } from "@/lib/domain/views/filters";
import { loadApplicableStatusSet, execSectorIdsOf, statusOptionDto, toTaskRef } from "@/server/tasks";
import { isContainerTask } from "@/lib/domain/tasks/unfinishedCount";
import { TASK_IN_ACTIVE_PROJECT_OR_LOOSE, TASK_NOT_IN_TEMPLATE } from "@/server/workFilters";
import { OBJECTIVE_REF_SELECT } from "@/lib/domain/objectives/select";
import { compareProjectTaskOrder } from "@/lib/domain/objectives/taskOrder";

// 062-subtareas: shape de cada fila; `_count.subtasks` es el conteo GLOBAL de
// hijas (todas, sin importar a qué sector estén vinculadas) — sirve para saber
// si la tarea es contenedora en cualquier vista, no solo en esta. `subtasks`
// (la anidación visible en ESTA página) se arma aparte, ver `nestByParent`.
const taskInclude = {
  links: { include: { sector: true, user: { select: { id: true, name: true } } } },
  // Mi día: `ownerId` (proyecto) y `groupId`/`ownerId` (sector hogar) para
  // decidir por tarea quién la puede poner en Mi día (`withMyDayPermission`).
  work: {
    select: { id: true, name: true, status: true, groupId: true, ownerId: true, group: { select: { id: true, name: true } } },
  },
  homeSector: {
    select: { id: true, name: true, groupId: true, ownerId: true, group: { select: { id: true, name: true } } },
  },
  labels: { include: { value: { include: { key: true } } } },
  status: true,
  parent: { select: { id: true, displayText: true } },
  _count: { select: { subtasks: true } },
  // objetivos: el chip "Proyecto › Objetivo" de TaskItem y el orden del grupo
  // de cada proyecto (`compareProjectTaskOrder`) necesitan el objetivo.
  objective: OBJECTIVE_REF_SELECT,
} as const;

/**
 * Agrupa un listado plano por padre — SOLO cuando el padre también está en el
 * MISMO listado (ruling 2026-08-29 sobre Tarea 11): una hija delegada a este
 * sector por vínculo propio (EXEC o REF) cuenta acá aunque su padre viva en
 * otro sector (spec, "consecuencia a aceptar"); si no se lista en algún lado
 * queda un pendiente que nadie puede encontrar ni completar (Principio I).
 *
 * - Si el padre de una tarea está en `tasks`, la tarea se saca del nivel raíz
 *   y se cuelga de `padre.subtasks` (no se repite suelta).
 * - Si el padre NO está en `tasks` (delegación a otro sector, o el padre
 *   pertenece a un proyecto y no tiene vínculo propio con ningún sector), la
 *   tarea queda plana en el nivel raíz — su propio `parent` (ya incluido en
 *   `taskInclude`) arma el `parentText` de la migaja en `withFlatLabels`.
 */
function nestByParent<T extends { id: string; parentId: string | null }>(
  tasks: T[],
): (T & { subtasks: T[] })[] {
  const idsInView = new Set(tasks.map((t) => t.id));
  const childrenByParentId = new Map<string, T[]>();
  for (const t of tasks) {
    if (t.parentId && idsInView.has(t.parentId)) {
      const siblings = childrenByParentId.get(t.parentId) ?? [];
      siblings.push(t);
      childrenByParentId.set(t.parentId, siblings);
    }
  }
  return tasks
    .filter((t) => !(t.parentId && idsInView.has(t.parentId))) // nivel raíz: sin padre visible acá
    .map((t) => ({ ...t, subtasks: childrenByParentId.get(t.id) ?? [] }));
}

/**
 * Adjunta el conjunto de estados aplicable (selector de estado en la UI, FR-011).
 * Recursivo (062-subtareas): si la tarea trae `subtasks`, cada hija pasa por el
 * MISMO cálculo — es el mismo mapper que el padre, para que `TaskItem` las
 * renderice igual.
 */
async function withStatusOptions<
  T extends {
    workId: string | null;
    sectorId: string | null;
    links: { type: string; sectorId: string | null }[];
    subtasks?: unknown[];
  },
>(tasks: T[]): Promise<(T & { statusOptions: ReturnType<typeof statusOptionDto>[] })[]> {
  return Promise.all(
    tasks.map(async (t) => {
      const statusOptions = (await loadApplicableStatusSet(t.workId, t.sectorId, execSectorIdsOf(t.links))).map(
        statusOptionDto,
      );
      const subtasks = t.subtasks
        ? await withStatusOptions(t.subtasks as unknown as T[])
        : undefined;
      return { ...t, statusOptions, ...(subtasks ? { subtasks } : {}) };
    }),
  );
}

/**
 * Aplana el include crudo de `labels` al shape del contrato (análogo a
 * works/[id]), agrega `parentText` y descarta el `_count` interno crudo de
 * Prisma. Recursivo (062-subtareas): cada hija de `subtasks` pasa por el
 * MISMO aplanado.
 *
 * `subtaskCount`/`subtaskDone` son SIEMPRE el total GLOBAL de hijas de la
 * tarea (hallazgo Importante 1 de revisión) — el mismo significado que en
 * `works/[id]/route.ts` y `portal.ts`, para que un padre no muestre "0/3" acá
 * y "2/3" en el proyecto. `subtaskCount` sale de `_count.subtasks` (ya viaja
 * en la fila); `subtaskDone` sale de `doneByParentId` (query aparte, ver
 * `GET`) porque Prisma no cuenta relaciones filtradas por status acá. Esto es
 * DISTINTO del array `subtasks` (las hijas anidadas VISIBLES en esta página en
 * particular, ver `nestByParent`) — pueden diferir en tamaño.
 */
function withFlatLabels<
  T extends {
    id: string;
    labels: { keyId: string; valueId: string; value: { name: string; color: string; key: { name: string } } }[];
    parent?: { id: string; displayText: string } | null;
    subtasks?: unknown[];
    status: { type: "IN_PROGRESS" | "FINAL" };
    _count?: { subtasks: number };
  },
>(
  task: T,
  doneByParentId: Map<string, number>,
): Omit<T, "labels" | "parent" | "subtasks" | "_count"> & {
  parentText: string | null;
  labels: { keyId: string; keyName: string; valueId: string; valueName: string; color: string }[];
  subtasks: unknown[];
  subtaskCount: number;
  subtaskDone: number;
} {
  const { labels, parent, subtasks: rawSubtasks, _count, ...rest } = task;
  const subtasks = rawSubtasks ? (rawSubtasks as T[]).map((s) => withFlatLabels(s, doneByParentId)) : [];
  return {
    ...rest,
    parentText: parent?.displayText ?? null,
    labels: labels.map((l) => ({
      keyId: l.keyId,
      keyName: l.value.key.name,
      valueId: l.valueId,
      valueName: l.value.name,
      color: l.value.color,
    })),
    subtasks,
    subtaskCount: _count?.subtasks ?? 0,
    subtaskDone: doneByParentId.get(task.id) ?? 0,
  };
}

/**
 * Mi día: en un sector conviven tareas de distintos proyectos, así que el
 * permiso de ponerlas en Mi día va por tarea (no por página como en el
 * proyecto). Recursivo sobre las hijas anidadas.
 */
function withMyDayPermission<
  T extends {
    work: { groupId: string | null; ownerId: string | null } | null;
    homeSector: { groupId: string | null; ownerId: string | null } | null;
    subtasks: unknown[];
  },
>(ctx: UserContext, task: T): T & { canManageMyDay: boolean } {
  const scopeOf = (e: { groupId: string | null; ownerId: string | null } | null) =>
    e ? { groupId: e.groupId, ownerId: e.ownerId } : null;
  return {
    ...task,
    canManageMyDay: canManageMyDay(ctx, { workScope: scopeOf(task.work), homeSector: scopeOf(task.homeSector) }),
    subtasks: (task.subtasks as T[]).map((s) => withMyDayPermission(ctx, s)),
  };
}

/**
 * Vista de sector (FR-010/011): `exec` = tareas que se ejecutan acá (completables);
 * `refs` = apartado de referencias (FR-040, solo lectura). Filtros combinables (FR-013).
 */
export const GET = withApi<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const session = await requireInternal();
  const { id } = await params;

  const sector = await prisma.sector.findUnique({
    where: { id },
    include: { group: { select: { id: true, name: true, publicRead: true } } },
  });
  if (!sector) throw notFound();

  const ctx = await getUserContext(session.user.id);
  const level = accessSector(ctx, {
    id: sector.id,
    groupId: sector.groupId,
    ownerId: sector.ownerId,
    groupPublicRead: sector.group?.publicRead ?? false,
  });
  if (level === "none") throw notFound();

  const url = new URL(req.url);
  const filters: TaskFilters = {
    workId: url.searchParams.get("workId"),
    refSectorId: url.searchParams.get("refSectorId"),
    statusId: url.searchParams.get("statusId"),
    statusType: (url.searchParams.get("statusType") as TaskFilters["statusType"]) ?? null,
  };
  const labelValueId = url.searchParams.get("labelValueId");
  const labelKeyId = url.searchParams.get("labelKeyId");
  const labelWhere = labelValueId
    ? { labels: { some: { valueId: labelValueId, ...(labelKeyId ? { keyId: labelKeyId } : {}) } } }
    : labelKeyId
      ? { labels: { some: { keyId: labelKeyId } } }
      : {};

  // 062-subtareas: SIN filtro de `parentId` acá — una hija vinculada a este
  // sector por sí misma (EXEC o REF) tiene que listarse, tenga o no a su padre
  // en esta misma vista (ver `nestByParent`, ruling 2026-08-29).
  // objetivos (higiene de plantillas): los filtros compartidos traen `OR`;
  // `labelWhere` solo aporta `labels`, así que esparcir ambos no pisa nada.
  const [execLinks, refLinks, loose] = await Promise.all([
    prisma.taskLink.findMany({
      where: {
        sectorId: id,
        type: "EXEC",
        task: { ...TASK_IN_ACTIVE_PROJECT_OR_LOOSE, ...labelWhere },
      },
      include: { task: { include: taskInclude } },
      orderBy: { task: { position: "asc" } },
    }),
    prisma.taskLink.findMany({
      where: {
        sectorId: id,
        type: "REF",
        task: { ...TASK_IN_ACTIVE_PROJECT_OR_LOOSE, ...labelWhere },
      },
      include: { task: { include: taskInclude } },
      orderBy: { task: { position: "asc" } },
    }),
    prisma.task.findMany({
      where: {
        sectorId: id,
        ...TASK_NOT_IN_TEMPLATE,
        ...labelWhere,
      },
      include: taskInclude,
      orderBy: { position: "asc" },
    }),
  ]);

  const dedupe = <T extends { id: string }>(items: T[]) => {
    const seen = new Set<string>();
    return items.filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true)));
  };

  // Anida DESPUÉS de deduplicar/filtrar (062-subtareas): exec y refs son listas
  // conceptualmente distintas, cada una anida solo dentro de sí misma — una
  // hija EXEC no cuelga de un padre que solo aparece en `refs`, y viceversa.
  const allExec = await withStatusOptions(
    nestByParent(applyTaskFilters(dedupe([...execLinks.map((l) => l.task), ...loose]), filters)),
  );
  // 062-subtareas (hallazgo Importante 3 de revisión): `allExec` ya viene
  // anidado — una hija colgada de `padre.subtasks` no tiene su propio id en
  // el nivel raíz. Si esa hija tiene ADEMÁS un REF al mismo sector, hay que
  // igual excluirla de `refs` (si no, aparece dos veces en la misma página:
  // una anidada bajo el padre en `exec`, otra suelta en `refs`).
  const execIds = new Set(
    allExec.flatMap((t) => [
      t.id,
      ...((t.subtasks as { id: string }[] | undefined) ?? []).map((s) => s.id),
    ]),
  );
  // Regla 8: la referencia da lectura a quien OPERA el sector; quien solo lo lee
  // ve las referencias a las que igual tiene acceso.
  let refTasks = dedupe(refLinks.map((l) => l.task)).filter((t) => !execIds.has(t.id));
  if (level !== "operate") {
    const readable = await Promise.all(
      refTasks.map(async (t) => taskAccess(ctx, await toTaskRef(t)) !== "none"),
    );
    refTasks = refTasks.filter((_, i) => readable[i]);
  }
  const refs = await withStatusOptions(nestByParent(applyTaskFilters(refTasks, filters)));

  // Split exec tasks: loose (no project) vs grouped by work
  const looseExec = allExec.filter((t) => t.workId === null);
  const byWorkMap = new Map<
    string,
    {
      work: { id: string; name: string; status: string; group: { id: string; name: string } | null };
      tasks: typeof allExec;
    }
  >();
  for (const t of allExec) {
    if (t.workId === null || !t.work) continue;
    let entry = byWorkMap.get(t.workId);
    if (!entry) {
      entry = {
        work: {
          id: t.work.id,
          name: t.work.name,
          status: t.work.status,
          group: t.work.group ? { id: t.work.group.id, name: t.work.group.name } : null,
        },
        tasks: [],
      };
      byWorkMap.set(t.workId, entry);
    }
    entry.tasks.push(t);
  }
  // objetivos: `position` es densa por sección {proyecto, objetivo}; ordenar
  // solo por `position` intercalaría objetivos. Generales primero, después
  // cada objetivo en su orden (sort estable: sin objetivos, orden de siempre).
  for (const entry of byWorkMap.values()) entry.tasks.sort(compareProjectTaskOrder);
  const byWork = [...byWorkMap.values()].sort((a, b) => a.work.name.localeCompare(b.work.name));

  // 062-subtareas: `allExec` son los ítems de nivel raíz de ESTA vista (un
  // contenedor con hijas visibles acá, una hoja suelta, o una hija delegada sin
  // su padre a la vista). La contenedora se decide con `_count.subtasks`
  // GLOBAL (todas las hijas, en cualquier sector) — no con las hijas
  // localmente visibles: una tarea puede aparecer acá vía su propio vínculo
  // EXEC sin que ninguna de sus hijas esté vinculada a este mismo sector, y
  // aun así sigue siendo un contenedor en cualquier otro lado (no debe contar
  // acá tampoco, o se duplicaría con el sector donde sí se ven sus hijas).
  // Si es contenedora, no suma ella — suman las hijas visibles en ESTA vista
  // (`t.subtasks`, ya anidadas por `nestByParent`).
  let totalCount = 0;
  let doneCount = 0;
  for (const t of allExec) {
    if (isContainerTask({ subtaskCount: t._count.subtasks })) {
      const subtasks = t.subtasks as { status: { type: "IN_PROGRESS" | "FINAL" } }[];
      totalCount += subtasks.length;
      doneCount += subtasks.filter((s) => s.status.type === "FINAL").length;
    } else {
      totalCount += 1;
      if (t.status.type === "FINAL") doneCount += 1;
    }
  }

  // 062-subtareas (hallazgo Importante 1 de revisión): `subtaskCount`/
  // `subtaskDone` del DTO son SIEMPRE el total GLOBAL de hijas (no solo las
  // visibles en esta página) — mismo significado que en works/[id] y portal.
  // `subtaskCount` ya viaja en `_count.subtasks`; para `subtaskDone` hace
  // falta esta consulta aparte (Prisma no cuenta relaciones filtradas por
  // status dentro de `_count`), acotada a los padres realmente presentes acá.
  type WithSubtaskCount = { id: string; _count: { subtasks: number } };
  const containerIds = [...allExec, ...refs]
    .flatMap((t) => [t as WithSubtaskCount, ...((t.subtasks as WithSubtaskCount[] | undefined) ?? [])])
    .filter((t) => isContainerTask({ subtaskCount: t._count.subtasks }))
    .map((t) => t.id);
  const doneChildren =
    containerIds.length > 0
      ? await prisma.task.findMany({
          where: { parentId: { in: containerIds } },
          select: { parentId: true, status: { select: { type: true } } },
        })
      : [];
  const doneByParentId = new Map<string, number>();
  for (const c of doneChildren) {
    if (!c.parentId || c.status.type !== "FINAL") continue;
    doneByParentId.set(c.parentId, (doneByParentId.get(c.parentId) ?? 0) + 1);
  }

  return NextResponse.json({
    sector: {
      id: sector.id,
      name: sector.name,
      color: sector.color,
      description: sector.description,
      scope: sector.groupId
        ? { type: "GROUP", groupId: sector.groupId, groupName: sector.group?.name }
        : sector.ownerId
          ? { type: "PERSONAL", ownerId: sector.ownerId }
          : { type: "GLOBAL" },
    },
    level,
    loose: looseExec.map((t) => withMyDayPermission(ctx, withFlatLabels(t, doneByParentId))),
    byWork: byWork.map((entry) => ({
      ...entry,
      tasks: entry.tasks.map((t) => withMyDayPermission(ctx, withFlatLabels(t, doneByParentId))),
    })),
    refs: refs.map((t) => withMyDayPermission(ctx, withFlatLabels(t, doneByParentId))),
    metrics: { total: totalCount, done: doneCount },
  });
});
