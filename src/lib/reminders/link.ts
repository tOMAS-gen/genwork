/**
 * link.ts — resuelve el vínculo opcional de un recordatorio (Work/Sector/Task) a
 * una ruta navegable + label, e informa si el recurso todavía existe (vínculo roto).
 * Usado por el email y por la campanita. Se resuelve para un destinatario: si no
 * tiene acceso al recurso, no recibe su nombre ni su ruta.
 */

import { prisma } from "@/lib/db/client";
import type { ReminderLinkKind } from "@/lib/domain/reminders/types";
import { access, taskAccess, type UserContext } from "@/lib/domain/permissions";
import { canReadSector } from "@/server/sectors";
import { toTaskRef } from "@/server/tasks";

export interface ResolvedLink {
  available: boolean;
  path: string | null; // ruta relativa (ej. /works/<id>)
  label: string | null;
}

const NO_LINK: ResolvedLink = { available: false, path: null, label: null };

export async function resolveReminderLink(
  linkType: ReminderLinkKind | null,
  linkId: string | null,
  viewer: UserContext,
): Promise<ResolvedLink | null> {
  if (!linkType || !linkId) return null;

  if (linkType === "WORK") {
    const work = await prisma.work.findUnique({
      where: { id: linkId },
      select: { name: true, groupId: true, ownerId: true, group: { select: { publicRead: true } } },
    });
    if (work && access(viewer, { ...work, groupPublicRead: work.group?.publicRead ?? false }) === "none") return NO_LINK;
    return { available: !!work, path: `/works/${linkId}`, label: work?.name ?? null };
  }
  if (linkType === "SECTOR") {
    const sector = await prisma.sector.findUnique({ where: { id: linkId }, select: { name: true } });
    if (sector && !(await canReadSector(viewer, linkId))) return NO_LINK;
    return { available: !!sector, path: `/sectors/${linkId}`, label: sector?.name ?? null };
  }
  // TASK: las tareas viven dentro de un trabajo o sector; se navega a su contenedor.
  const task = await prisma.task.findUnique({
    where: { id: linkId },
    select: { displayText: true, workId: true, sectorId: true, links: true },
  });
  if (!task || taskAccess(viewer, await toTaskRef(task)) === "none") return NO_LINK;
  const path = task.workId ? `/works/${task.workId}` : task.sectorId ? `/sectors/${task.sectorId}` : null;
  return { available: !!path, path, label: task.displayText };
}

/** Base URL absoluta de la app para enlaces en emails. */
export function appBaseUrl(): string {
  return (
    process.env.NEXTAUTH_URL ||
    process.env.AUTH_URL ||
    process.env.APP_URL ||
    "http://localhost:3010"
  ).replace(/\/$/, "");
}
