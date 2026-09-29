"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Dialog } from "@/components/ui/Dialog";
import { showConfirm } from "@/components/ui/ConfirmDialog";
import { EmptyState } from "@/components/ui/EmptyState";
import { SettingsGroup, SettingsRow } from "@/components/ui/SettingsRows";
import { api } from "@/components/ui/useApi";
import { Folder } from "@/components/ui/icons";
import type { ProjectFolderOption } from "@/components/projects/ProjectFolderSelect";

interface GroupOption {
  id: string;
  name: string;
}

/** Etiqueta del ámbito de una carpeta: "Personal" o el nombre del grupo. */
function scopeLabel(folder: ProjectFolderOption) {
  return folder.groupName ? `Grupo ${folder.groupName}` : "Personal";
}

function countLabel(count: number) {
  return `${count} ${count === 1 ? "proyecto" : "proyectos"}`;
}

/**
 * "Gestionar carpetas" (feature 063): alta de carpetas de proyectos y, al tocar
 * una, su renombre o borrado. Borrar una carpeta nunca borra proyectos: quedan
 * sin carpeta. Todo pasa dentro del mismo diálogo (un menú flotante quedaría
 * detrás de un `<dialog>` modal).
 */
export function ManageProjectFoldersDialog({
  open,
  onClose,
  onChanged,
}: {
  open: boolean;
  onClose: () => void;
  /** Algo cambió (alta, renombre o borrado): recargar proyectos y filtros. */
  onChanged: () => void;
}) {
  const [folders, setFolders] = useState<ProjectFolderOption[] | null>(null);
  const [groups, setGroups] = useState<GroupOption[]>([]);
  const [newScope, setNewScope] = useState("");
  const [newName, setNewName] = useState("");
  const [editing, setEditing] = useState<ProjectFolderOption | null>(null);
  const [editName, setEditName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(() => {
    void api<ProjectFolderOption[]>("/api/project-folders")
      .then(setFolders)
      .catch((err) => {
        setFolders([]);
        setError((err as Error).message);
      });
  }, []);

  useEffect(() => {
    if (!open) return;
    setError("");
    setEditing(null);
    setFolders(null);
    setNewName("");
    load();
    void api<GroupOption[]>("/api/groups").then(setGroups).catch(() => {});
  }, [open, load]);

  const sections = useMemo(() => {
    const byScope = new Map<string, ProjectFolderOption[]>();
    for (const f of folders ?? []) {
      const key = scopeLabel(f);
      byScope.set(key, [...(byScope.get(key) ?? []), f]);
    }
    // Personal primero, después los grupos A-Z (mismo criterio que /sectors).
    return [...byScope.entries()].sort(([a], [b]) =>
      a === "Personal" ? -1 : b === "Personal" ? 1 : a.localeCompare(b, "es", { sensitivity: "base" }),
    );
  }, [folders]);

  const run = async (action: () => Promise<unknown>) => {
    setSaving(true);
    try {
      await action();
      setError("");
      load();
      onChanged();
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      setSaving(false);
    }
  };

  const create = async () => {
    const name = newName.trim();
    if (!name) {
      setError("Poné un nombre a la carpeta");
      return;
    }
    const ok = await run(() =>
      api("/api/project-folders", {
        method: "POST",
        body: JSON.stringify({ name, groupId: newScope || null }),
      }),
    );
    if (ok) setNewName("");
  };

  const rename = async () => {
    const name = editName.trim();
    if (!editing || !name) return;
    const ok = await run(() =>
      api(`/api/project-folders/${editing.id}`, { method: "PATCH", body: JSON.stringify({ name }) }),
    );
    if (ok) setEditing(null);
  };

  const remove = async () => {
    if (!editing) return;
    const confirmed = await showConfirm(
      editing.workCount > 0
        ? `Se elimina «${editing.name}». Sus proyectos (${editing.workCount}) no se borran: quedan sin carpeta.`
        : `Se elimina «${editing.name}», que no tiene proyectos.`,
      { title: "Eliminar carpeta", confirmLabel: "Eliminar", danger: true },
    );
    if (!confirmed) return;
    const ok = await run(() => api(`/api/project-folders/${editing.id}`, { method: "DELETE" }));
    if (ok) setEditing(null);
  };

  const errorLine = error && (
    <p className="pf-error" role="alert">
      {error}
    </p>
  );

  return (
    <Dialog open={open} onClose={onClose} title={editing ? "Editar carpeta" : "Carpetas de proyectos"}>
      {editing ? (
        <>
          <div className="dialog-field">
            <label htmlFor="pf-edit-name">Nombre</label>
            <input
              id="pf-edit-name"
              autoFocus
              value={editName}
              maxLength={80}
              onChange={(e) => setEditName(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void rename()}
            />
          </div>
          <p className="muted pf-hint">
            {scopeLabel(editing)} · {countLabel(editing.workCount)}
          </p>
          {errorLine}
          <div className="dialog-actions">
            <button type="button" className="btn btn-danger pf-delete" disabled={saving} onClick={() => void remove()}>
              Eliminar
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setError("");
                setEditing(null);
              }}
            >
              Volver
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={saving || !editName.trim() || editName.trim() === editing.name}
              onClick={() => void rename()}
            >
              Guardar
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="muted pf-hint">
            Agrupan los proyectos de un mismo cliente, organización o tipo de trabajo. En la nube
            cada una es una subcarpeta.
          </p>

          <div className="pf-create">
            <div className="dialog-field">
              <label htmlFor="pf-new-scope">Ámbito</label>
              <select id="pf-new-scope" value={newScope} onChange={(e) => setNewScope(e.target.value)}>
                <option value="">Personal</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    Grupo {g.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="dialog-field">
              <label htmlFor="pf-new-name">Nueva carpeta</label>
              <input
                id="pf-new-name"
                value={newName}
                maxLength={80}
                placeholder="Ej.: Acme"
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && void create()}
              />
            </div>
            <button type="button" className="btn btn-primary" disabled={saving} onClick={() => void create()}>
              Crear
            </button>
          </div>

          {errorLine}

          {folders === null ? (
            <p className="muted pf-hint" role="status">
              Cargando carpetas…
            </p>
          ) : sections.length === 0 ? (
            <EmptyState
              icon={Folder}
              title="Todavía no hay carpetas"
              description="Creá una y después mové proyectos con «Mover a carpeta…»."
            />
          ) : (
            <div className="pf-sections">
              {sections.map(([label, items]) => (
                <SettingsGroup key={label} label={label}>
                  {items.map((f) => (
                    <SettingsRow
                      key={f.id}
                      icon={Folder}
                      title={f.name}
                      subtitle={countLabel(f.workCount)}
                      onClick={() => {
                        setError("");
                        setEditName(f.name);
                        setEditing(f);
                      }}
                    />
                  ))}
                </SettingsGroup>
              ))}
            </div>
          )}
        </>
      )}
    </Dialog>
  );
}
