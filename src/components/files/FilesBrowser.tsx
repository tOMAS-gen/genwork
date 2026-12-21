"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/components/ui/useApi";
import { Skeleton } from "@/components/ui/Skeleton";
import { Upload, Folder, FileText, Download, Trash2, Share2, Copy, Check, Clock, Pencil, X, AlertCircle } from "@/components/ui/icons";
import { Dialog } from "@/components/ui/Dialog";
import { EmptyState } from "@/components/ui/EmptyState";
import { ProgressRing } from "@/components/ui/ProgressRing";
import { UploadAbortedError, uploadWorkFile } from "./uploadFile";
import { downloadWorkFile } from "./downloadFile";

interface StorageFileInfo {
  name: string;
  path: string;
  size: number;
  isDirectory: boolean;
  lastModified: string;
  mimeType: string;
}

interface FilesResponse {
  files: StorageFileInfo[];
  nextcloudUrl: string | null;
  /**
   * Presentes solo cuando el trabajo todavía no tiene carpeta creada
   * (feature 054, T005): `folderEnabled=false` → sin habilitar;
   * `folderEnabled=true` con `nextcloudUrl=null` y `files=[]` → carpeta
   * habilitada pero el job `CREATE_WORK_FOLDER` todavía no terminó.
   * Ausentes (undefined) cuando la carpeta ya existe → comportamiento actual.
   */
  folderEnabled?: boolean;
  canEnableFolder?: boolean;
}

/** Acceso compartido de un archivo/carpeta puntual (FR-004/FR-010, T034). */
interface FileShare {
  id: string;
  mode: "LINK" | "INTERNAL";
  linkUrl?: string;
  expiresAt?: string;
  targetUserId?: string;
  targetSectorId?: string;
  /** Nombre/email legible del destinatario interno — solo para mostrar "a quién". */
  targetUserName?: string;
  targetSectorName?: string;
}

/** Mensaje consistente para 424 STORAGE_IDENTITY_MISSING (FR-011, T026). */
const STORAGE_IDENTITY_MESSAGE = "Vinculá tu cuenta para gestionar archivos";

/**
 * Si el error viene de un 424 STORAGE_IDENTITY_MISSING, devuelve el linkUrl
 * a usar (el que trae el backend, o /settings como fallback). Si no, null.
 */
function parseStorageIdentityError(err: unknown): { linkUrl: string } | null {
  const status = (err as { status?: number }).status;
  const body = (err as { body?: { error?: { code?: string; linkUrl?: string } } }).body;
  if (status === 424 && body?.error?.code === "STORAGE_IDENTITY_MISSING") {
    return { linkUrl: body?.error?.linkUrl || "/settings" };
  }
  return null;
}

/** Aviso "Vinculá tu cuenta" con link a Ajustes — mismo estilo en todos los puntos donde puede aparecer un 424. */
function StorageIdentityNotice({ message, linkUrl }: { message: string; linkUrl: string }) {
  return (
    <p style={{ color: "var(--danger)", margin: 0 }}>
      {message} <a href={linkUrl}>Vincular cuenta</a>
    </p>
  );
}

/** Tamaño legible (B/KB/MB/GB) — misma escala que el resto de la UI. */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** Archivo en la cola de subida del visor, con su progreso. */
interface UploadItem {
  id: string;
  name: string;
  size: number;
  loaded: number;
  status: "pending" | "uploading" | "done" | "error";
  error?: string;
  controller: AbortController;
}

/** Subidas en paralelo: más no acelera y satura la conexión del usuario. */
const UPLOAD_CONCURRENCY = 3;

/** Fecha relativa simple (hace N unidades) para el listado de archivos. */
function formatRelativeDate(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  const diffSec = Math.floor(diffMs / 1000);
  if (diffSec < 60) return "recién";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `hace ${diffMin} min`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `hace ${diffHour} h`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return `hace ${diffDay} d`;
  const diffMonth = Math.floor(diffDay / 30);
  if (diffMonth < 12) return `hace ${diffMonth} m`;
  const diffYear = Math.floor(diffMonth / 12);
  return `hace ${diffYear} a`;
}

/**
 * Explorador de la carpeta de almacenamiento del proyecto (feature 028, extendido
 * por feature 051): listar/navegar, subir, crear carpetas, descargar, renombrar,
 * eliminar y compartir (link público o alta interna de un usuario de genwork).
 */
export function FilesBrowser({
  workId,
}: {
  workId: string;
}) {
  // Migas de navegación: path (ruta en Nextcloud, ID en Drive) + nombre visible.
  const [trail, setTrail] = useState<{ path: string; name: string }[]>([]);
  const currentPath = trail.length > 0 ? trail[trail.length - 1].path : "";
  const [files, setFiles] = useState<StorageFileInfo[]>([]);
  const [nextcloudUrl, setNextcloudUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [errorLinkUrl, setErrorLinkUrl] = useState<string | null>(null);
  // --- Habilitación de carpeta bajo demanda (feature 054, T006) ---
  const [folderEnabled, setFolderEnabled] = useState<boolean | undefined>(undefined);
  const [canEnableFolder, setCanEnableFolder] = useState(false);
  const [enabling, setEnabling] = useState(false);
  const [enableError, setEnableError] = useState<string | null>(null);
  const [enableErrorLinkUrl, setEnableErrorLinkUrl] = useState<string | null>(null);
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const [downloadError, setDownloadError] = useState<{ message: string; linkUrl?: string } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderError, setNewFolderError] = useState<string | null>(null);
  const [newFolderLinkUrl, setNewFolderLinkUrl] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<StorageFileInfo | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteLinkUrl, setDeleteLinkUrl] = useState<string | null>(null);
  const [renameTarget, setRenameTarget] = useState<StorageFileInfo | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [renameLinkUrl, setRenameLinkUrl] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // --- Compartir (T034, FR-004/FR-010/FR-009) ---
  const [shareTarget, setShareTarget] = useState<StorageFileInfo | null>(null);
  const [shares, setShares] = useState<FileShare[]>([]);
  const [sharesLoading, setSharesLoading] = useState(false);
  const [sharesError, setSharesError] = useState<string | null>(null);
  const [sharesErrorLinkUrl, setSharesErrorLinkUrl] = useState<string | null>(null);
  const [revokingShareId, setRevokingShareId] = useState<string | null>(null);
  const [shareMode, setShareMode] = useState<"LINK" | "INTERNAL">("LINK");
  const [sharePassword, setSharePassword] = useState("");
  const [shareExpiresAt, setShareExpiresAt] = useState("");
  const [shareTargetEmail, setShareTargetEmail] = useState("");
  const [creatingShare, setCreatingShare] = useState(false);
  const [createShareError, setCreateShareError] = useState<string | null>(null);
  const [createShareLinkUrl, setCreateShareLinkUrl] = useState<string | null>(null);
  const [newShareLink, setNewShareLink] = useState<string | null>(null);
  const [linkCopied, setLinkCopied] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    setErrorLinkUrl(null);
    setDownloadError(null);
    const url = `/api/works/${workId}/files?path=${encodeURIComponent(currentPath)}`;
    void api<FilesResponse>(url)
      .then((data) => {
        setFiles(data.files);
        setNextcloudUrl(data.nextcloudUrl);
        setFolderEnabled(data.folderEnabled);
        setCanEnableFolder(data.canEnableFolder ?? false);
      })
      .catch((err) => {
        const identity = parseStorageIdentityError(err);
        if (identity) {
          setError(STORAGE_IDENTITY_MESSAGE);
          setErrorLinkUrl(identity.linkUrl);
          return;
        }
        const status = (err as { status?: number }).status;
        const message =
          status === 503
            ? "Nextcloud no disponible"
            : (err as Error).message || "Error al cargar archivos";
        setError(message);
      })
      .finally(() => setLoading(false));
  }, [workId, currentPath]);

  useEffect(load, [load]);

  const uploading = uploads.some((u) => u.status === "pending" || u.status === "uploading");

  const patchUpload = useCallback((id: string, patch: Partial<UploadItem>) => {
    setUploads((prev) => prev.map((u) => (u.id === id ? { ...u, ...patch } : u)));
  }, []);

  const handleUpload = useCallback(
    async (fileList: FileList | File[]) => {
      const list = Array.from(fileList);
      if (list.length === 0) return;
      const jobs = list.map((file) => ({
        file,
        item: {
          id: crypto.randomUUID(),
          name: file.name,
          size: file.size,
          loaded: 0,
          status: "pending",
          controller: new AbortController(),
        } satisfies UploadItem as UploadItem,
      }));
      setUploads((prev) => [
        // Una tanda nueva limpia las subidas terminadas de la anterior.
        ...prev.filter((u) => u.status !== "done"),
        ...jobs.map((j) => j.item),
      ]);

      // La carpeta destino es la navegada al soltar los archivos, aunque el
      // usuario siga navegando mientras sube.
      const path = currentPath;
      let next = 0;
      const worker = async () => {
        while (next < jobs.length) {
          const { file, item } = jobs[next++];
          if (item.controller.signal.aborted) continue;
          patchUpload(item.id, { status: "uploading" });
          try {
            await uploadWorkFile(workId, file, path, {
              signal: item.controller.signal,
              onProgress: (loaded) => patchUpload(item.id, { loaded }),
            });
            patchUpload(item.id, { status: "done", loaded: item.size });
          } catch (err) {
            if (err instanceof UploadAbortedError) continue;
            patchUpload(item.id, { status: "error", error: (err as Error).message });
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, jobs.length) }, worker));
      load();
    },
    [workId, currentPath, load, patchUpload],
  );

  /** Cancela una subida en curso o pendiente y la saca de la lista. */
  const cancelUpload = useCallback((item: UploadItem) => {
    item.controller.abort();
    setUploads((prev) => prev.filter((u) => u.id !== item.id));
  }, []);

  // Las subidas terminadas OK se van solas; las fallidas quedan a la vista.
  useEffect(() => {
    if (uploading || !uploads.some((u) => u.status === "done")) return;
    const t = setTimeout(() => setUploads((prev) => prev.filter((u) => u.status !== "done")), 4000);
    return () => clearTimeout(t);
  }, [uploading, uploads]);

  // Cerrar o recargar la pestaña corta las subidas: se pide confirmación.
  useEffect(() => {
    if (!uploading) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [uploading]);

  const uploadTotals = uploads.reduce(
    (acc, u) => (u.status === "error" ? acc : { loaded: acc.loaded + u.loaded, size: acc.size + u.size }),
    { loaded: 0, size: 0 },
  );
  const uploadPercent = uploadTotals.size > 0 ? Math.round((uploadTotals.loaded / uploadTotals.size) * 100) : 0;

  /** Habilita la carpeta de storage del proyecto (T004) y refresca el listado. */
  const handleEnable = useCallback(async () => {
    if (enabling) return;
    setEnabling(true);
    setEnableError(null);
    setEnableErrorLinkUrl(null);
    try {
      await api<{ folderEnabled: boolean; folderCreated: boolean }>(
        `/api/works/${workId}/files/enable`,
        { method: "POST" },
      );
      load();
    } catch (err) {
      const identity = parseStorageIdentityError(err);
      if (identity) {
        setEnableError(STORAGE_IDENTITY_MESSAGE);
        setEnableErrorLinkUrl(identity.linkUrl);
      } else {
        const status = (err as { status?: number }).status;
        setEnableError(
          status === 403
            ? "Solo un administrador puede habilitar la carpeta de este proyecto"
            : (err as Error).message || "No se pudo habilitar la carpeta",
        );
      }
    } finally {
      setEnabling(false);
    }
  }, [workId, enabling, load]);

  const createFolder = useCallback(
    async (name: string) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      setCreatingFolder(true);
      setNewFolderError(null);
      setNewFolderLinkUrl(null);
      try {
        await api<{ path: string }>(`/api/works/${workId}/files/folder`, {
          method: "POST",
          body: JSON.stringify({ path: currentPath, name: trimmed }),
        });
        setNewFolderOpen(false);
        setNewFolderName("");
        load();
      } catch (err) {
        const identity = parseStorageIdentityError(err);
        if (identity) {
          setNewFolderError(STORAGE_IDENTITY_MESSAGE);
          setNewFolderLinkUrl(identity.linkUrl);
        } else {
          setNewFolderError((err as Error).message || "No se pudo crear la carpeta");
        }
      } finally {
        setCreatingFolder(false);
      }
    },
    [workId, currentPath, load],
  );

  const openFolder = (file: StorageFileInfo) => {
    setTrail((prev) => [...prev, { path: file.path, name: file.name }]);
  };

  const openFile = () => {
    if (nextcloudUrl) window.open(nextcloudUrl, "_blank");
  };

  const handleDownload = useCallback(
    async (file: StorageFileInfo) => {
      setDownloadError(null);
      try {
        await downloadWorkFile(workId, file);
      } catch (err) {
        const identity = parseStorageIdentityError(err);
        setDownloadError(
          identity
            ? { message: STORAGE_IDENTITY_MESSAGE, linkUrl: identity.linkUrl }
            : { message: `No se pudo descargar "${file.name}": ${(err as Error).message}` },
        );
      }
    },
    [workId],
  );

  const confirmDelete = useCallback(async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    setDeleteError(null);
    setDeleteLinkUrl(null);
    try {
      await api<void>(
        `/api/works/${workId}/files?path=${encodeURIComponent(deleteTarget.path)}`,
        { method: "DELETE" },
      );
      setDeleteTarget(null);
      load();
    } catch (err) {
      const identity = parseStorageIdentityError(err);
      if (identity) {
        setDeleteError(STORAGE_IDENTITY_MESSAGE);
        setDeleteLinkUrl(identity.linkUrl);
      } else {
        setDeleteError((err as Error).message || "No se pudo eliminar");
      }
    } finally {
      setDeleting(false);
    }
  }, [workId, deleteTarget, load]);

  const confirmRename = useCallback(async () => {
    const trimmed = renameValue.trim();
    if (!renameTarget || !trimmed || trimmed === renameTarget.name) return;
    setRenaming(true);
    setRenameError(null);
    setRenameLinkUrl(null);
    try {
      await api<{ path: string }>(`/api/works/${workId}/files`, {
        method: "PATCH",
        body: JSON.stringify({ path: renameTarget.path, newName: trimmed }),
      });
      setRenameTarget(null);
      load();
    } catch (err) {
      const identity = parseStorageIdentityError(err);
      if (identity) {
        setRenameError(STORAGE_IDENTITY_MESSAGE);
        setRenameLinkUrl(identity.linkUrl);
      } else {
        setRenameError((err as Error).message || "No se pudo renombrar");
      }
    } finally {
      setRenaming(false);
    }
  }, [workId, renameTarget, renameValue, load]);

  /** Re-fetch de los shares vigentes del elemento (FR-009: refresco inmediato). */
  const loadShares = useCallback(
    (path: string) => {
      setSharesLoading(true);
      setSharesError(null);
      setSharesErrorLinkUrl(null);
      void api<{ shares: FileShare[] }>(
        `/api/works/${workId}/files/share?path=${encodeURIComponent(path)}`,
      )
        .then((data) => setShares(data.shares))
        .catch((err) => {
          const identity = parseStorageIdentityError(err);
          if (identity) {
            setSharesError(STORAGE_IDENTITY_MESSAGE);
            setSharesErrorLinkUrl(identity.linkUrl);
            return;
          }
          setSharesError((err as Error).message || "No se pudieron cargar los accesos compartidos");
        })
        .finally(() => setSharesLoading(false));
    },
    [workId],
  );

  const openShare = (file: StorageFileInfo) => {
    setShareTarget(file);
    setShareMode("LINK");
    setSharePassword("");
    setShareExpiresAt("");
    setShareTargetEmail("");
    setCreateShareError(null);
    setCreateShareLinkUrl(null);
    setNewShareLink(null);
    setLinkCopied(false);
    loadShares(file.path);
  };

  const createShare = useCallback(async () => {
    if (!shareTarget) return;
    setCreatingShare(true);
    setCreateShareError(null);
    setCreateShareLinkUrl(null);
    setNewShareLink(null);
    try {
      const body: Record<string, unknown> = { path: shareTarget.path, mode: shareMode };
      if (shareMode === "LINK") {
        if (sharePassword.trim()) body.password = sharePassword.trim();
        if (shareExpiresAt) body.expiresAt = new Date(shareExpiresAt).toISOString();
      } else {
        const email = shareTargetEmail.trim();
        if (!email) {
          setCreateShareError("Ingresá el email del destinatario");
          setCreatingShare(false);
          return;
        }
        const user = await api<{ id: string }>(
          `/api/works/${workId}/files/share/resolve-user?email=${encodeURIComponent(email)}`,
        );
        body.targetUserId = user.id;
      }
      const created = await api<FileShare>(`/api/works/${workId}/files/share`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      if (created.linkUrl) setNewShareLink(created.linkUrl);
      setSharePassword("");
      setShareExpiresAt("");
      setShareTargetEmail("");
      loadShares(shareTarget.path);
    } catch (err) {
      const identity = parseStorageIdentityError(err);
      if (identity) {
        setCreateShareError(STORAGE_IDENTITY_MESSAGE);
        setCreateShareLinkUrl(identity.linkUrl);
      } else {
        const status = (err as { status?: number }).status;
        const body = (err as { body?: { error?: { code?: string } } }).body;
        const code = body?.error?.code;
        const message =
          code === "TARGET_STORAGE_IDENTITY_MISSING"
            ? "Esa persona todavía no vinculó su cuenta de almacenamiento"
            : status === 404
              ? "No existe ningún usuario de genwork con ese email"
              : (err as Error).message || "No se pudo compartir";
        setCreateShareError(message);
      }
    } finally {
      setCreatingShare(false);
    }
  }, [workId, shareTarget, shareMode, shareTargetEmail, sharePassword, shareExpiresAt, loadShares]);

  const revokeShare = useCallback(
    async (shareId: string) => {
      if (!shareTarget) return;
      if (!window.confirm("¿Revocar este acceso compartido? El destinatario dejará de poder acceder.")) return;
      setRevokingShareId(shareId);
      setSharesError(null);
      setSharesErrorLinkUrl(null);
      try {
        await api<void>(`/api/works/${workId}/files/share/${shareId}`, { method: "DELETE" });
        loadShares(shareTarget.path);
      } catch (err) {
        const identity = parseStorageIdentityError(err);
        if (identity) {
          setSharesError(STORAGE_IDENTITY_MESSAGE);
          setSharesErrorLinkUrl(identity.linkUrl);
        } else {
          setSharesError((err as Error).message || "No se pudo revocar el acceso");
        }
      } finally {
        setRevokingShareId(null);
      }
    },
    [workId, shareTarget, loadShares],
  );

  const copyShareLink = useCallback((link: string) => {
    void navigator.clipboard.writeText(link).then(() => {
      setLinkCopied(true);
      setTimeout(() => setLinkCopied(false), 2000);
    });
  }, []);

  // Sin carpeta creada todavía (no habilitada, o habilitada pero el job de
  // creación no terminó): oculta subida/nueva carpeta/breadcrumb (T006).
  const folderPending = folderEnabled !== undefined;

  return (
    <div
      className={`file-explorer${dragging ? " file-explorer-dragging" : ""}`}
      onDragOver={(e) => {
        if (folderPending) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        if (!folderPending && e.dataTransfer.files.length) void handleUpload(e.dataTransfer.files);
      }}
    >
      {!folderPending && (
        <div style={{ display: "flex", justifyContent: "flex-end", gap: "var(--space-2)", marginBottom: "var(--space-3)" }}>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files?.length) void handleUpload(e.target.files);
              e.target.value = "";
            }}
          />
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => fileInputRef.current?.click()}
            style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
          >
            {uploading ? (
              <ProgressRing percent={uploadPercent} size={18} stroke={2.5} tone="ok">
                {null}
              </ProgressRing>
            ) : (
              <Upload size={16} />
            )}
            {uploading ? `Subiendo… ${uploadPercent}%` : "Subir archivo"}
          </button>
          <button
            type="button"
            className="btn btn-outline"
            onClick={() => {
              setNewFolderName("");
              setNewFolderError(null);
              setNewFolderLinkUrl(null);
              setNewFolderOpen(true);
            }}
            style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
          >
            <Folder size={16} />
            Nueva carpeta
          </button>
          {nextcloudUrl && (
            <a href={nextcloudUrl} target="_blank" rel="noopener noreferrer" className="btn btn-outline">
              Abrir en Nextcloud
            </a>
          )}
        </div>
      )}

      {uploads.length > 0 && (
        <ul className="file-uploads" aria-label="Subidas de archivos">
          {uploads.map((u) => {
            const percent = u.size > 0 ? Math.round((u.loaded / u.size) * 100) : u.status === "done" ? 100 : 0;
            return (
              <li key={u.id} className={`file-upload file-upload-${u.status}`}>
                <div className="file-upload-row">
                  {u.status === "done" ? (
                    <ProgressRing percent={100} size={20} stroke={2} tone="ok" label="Subido">
                      <Check size={12} />
                    </ProgressRing>
                  ) : u.status === "error" ? (
                    <ProgressRing percent={0} size={20} stroke={2} tone="danger" label="Error al subir">
                      <AlertCircle size={12} />
                    </ProgressRing>
                  ) : (
                    <ProgressRing
                      percent={percent}
                      size={20}
                      stroke={2}
                      label={`${u.name}: ${u.status === "pending" ? "En espera" : `${percent}%`}`}
                    >
                      {null}
                    </ProgressRing>
                  )}
                  <span className="file-upload-name" title={u.name}>{u.name}</span>
                  <span className="file-upload-meta">
                    {u.status === "pending" && "En espera"}
                    {u.status === "uploading" && (
                      <>
                        <span className="file-upload-percent">{percent}%</span>
                        {` · ${formatSize(u.loaded)} de ${formatSize(u.size)}`}
                      </>
                    )}
                    {u.status === "done" && "Subido"}
                    {u.status === "error" && (u.error || "Error al subir")}
                  </span>
                  {u.status === "pending" || u.status === "uploading" ? (
                    <button
                      type="button"
                      className="file-upload-dismiss"
                      onClick={() => cancelUpload(u)}
                      aria-label={`Cancelar subida de ${u.name}`}
                      title="Cancelar"
                    >
                      <X size={14} />
                    </button>
                  ) : u.status === "error" ? (
                    <button
                      type="button"
                      className="file-upload-dismiss"
                      onClick={() => setUploads((prev) => prev.filter((x) => x.id !== u.id))}
                      aria-label={`Descartar ${u.name}`}
                      title="Descartar"
                    >
                      <X size={14} />
                    </button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {downloadError && (
        <div role="alert" style={{ marginBottom: "var(--space-3)" }}>
          {downloadError.linkUrl ? (
            <StorageIdentityNotice message={downloadError.message} linkUrl={downloadError.linkUrl} />
          ) : (
            <p style={{ color: "var(--danger)", margin: 0 }}>{downloadError.message}</p>
          )}
        </div>
      )}

      {!folderPending && currentPath && (
        <div className="file-explorer-breadcrumb">
          <button type="button" onClick={() => setTrail([])}>
            Raíz
          </button>
          {trail.map((crumb, i) => (
            <span key={crumb.path} style={{ display: "inline-flex", alignItems: "center", gap: "var(--space-1)" }}>
              <span>/</span>
              {i < trail.length - 1 ? (
                <button type="button" onClick={() => setTrail((prev) => prev.slice(0, i + 1))}>
                  {crumb.name}
                </button>
              ) : (
                <span>{crumb.name}</span>
              )}
            </span>
          ))}
        </div>
      )}

      {loading && (
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)" }}>
          <Skeleton variant="text" height="36px" />
          <Skeleton variant="text" height="36px" />
          <Skeleton variant="text" height="36px" />
          <Skeleton variant="text" height="36px" />
        </div>
      )}

      {!loading && error && errorLinkUrl && (
        <StorageIdentityNotice message={error} linkUrl={errorLinkUrl} />
      )}
      {!loading && error && !errorLinkUrl && (
        <p style={{ color: "var(--danger)", margin: 0 }}>{error}</p>
      )}

      {!loading && !error && folderEnabled === false && (
        <div>
          {canEnableFolder ? (
            <EmptyState
              icon={Folder}
              title="Carpeta no habilitada"
              description="Este proyecto todavía no tiene carpeta de archivos. Habilitala para poder subir, organizar y compartir documentos."
              action={{
                label: enabling ? "Habilitando…" : "Habilitar carpeta",
                onClick: () => void handleEnable(),
              }}
            />
          ) : (
            <EmptyState
              icon={Folder}
              title="Carpeta no habilitada"
              description="Pedile a un administrador del grupo (o al dueño, si es un proyecto personal) que habilite la carpeta de archivos."
            />
          )}
          {enableError && enableErrorLinkUrl && (
            <div style={{ textAlign: "center", marginTop: "var(--space-2)" }}>
              <StorageIdentityNotice message={enableError} linkUrl={enableErrorLinkUrl} />
            </div>
          )}
          {enableError && !enableErrorLinkUrl && (
            <p style={{ color: "var(--danger)", textAlign: "center", marginTop: "var(--space-2)" }}>
              {enableError}
            </p>
          )}
        </div>
      )}

      {!loading && !error && folderEnabled === true && (
        <EmptyState
          icon={Clock}
          title="Creando carpeta…"
          description="La carpeta se está creando en el almacenamiento. Esto puede tardar unos segundos — volvé a intentar en breve."
          action={{ label: "Actualizar", onClick: load }}
        />
      )}

      {!loading && !error && folderEnabled === undefined && files.length === 0 && (
        <p className="muted">Sin archivos</p>
      )}

      {!loading && !error && folderEnabled === undefined && files.length > 0 && (
        <div>
          {files.map((file) => (
            <div
              key={file.path}
              className="file-item"
              onClick={() => (file.isDirectory ? openFolder(file) : openFile())}
            >
              <span aria-hidden="true" className="muted" style={{ display: "inline-flex", flexShrink: 0 }}>
                {file.isDirectory ? <Folder size={16} /> : <FileText size={16} />}
              </span>
              <span className="file-item-name">{file.name}</span>
              {!file.isDirectory && <span className="file-item-size">{formatSize(file.size)}</span>}
              <span className="muted" style={{ flexShrink: 0 }}>
                {formatRelativeDate(file.lastModified)}
              </span>
              <span style={{ display: "inline-flex", gap: "var(--space-1)", flexShrink: 0 }}>
                {!file.isDirectory && (
                  <button
                    type="button"
                    className="icon-btn"
                    title="Descargar"
                    aria-label={`Descargar ${file.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleDownload(file);
                    }}
                  >
                    <Download size={16} />
                  </button>
                )}
                <button
                  type="button"
                  className="icon-btn"
                  title="Compartir"
                  aria-label={`Compartir ${file.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    openShare(file);
                  }}
                >
                  <Share2 size={16} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  title="Renombrar"
                  aria-label={`Renombrar ${file.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setRenameError(null);
                    setRenameLinkUrl(null);
                    setRenameValue(file.name);
                    setRenameTarget(file);
                  }}
                >
                  <Pencil size={16} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  title="Eliminar"
                  aria-label={`Eliminar ${file.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setDeleteError(null);
                    setDeleteLinkUrl(null);
                    setDeleteTarget(file);
                  }}
                >
                  <Trash2 size={16} />
                </button>
              </span>
            </div>
          ))}
        </div>
      )}

      <Dialog
        open={newFolderOpen}
        onClose={() => setNewFolderOpen(false)}
        title="Nueva carpeta"
      >
        <div className="dialog-field">
          <label htmlFor="new-folder-name">Nombre</label>
          <input
            id="new-folder-name"
            autoFocus
            value={newFolderName}
            disabled={creatingFolder}
            onChange={(e) => setNewFolderName(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void createFolder(newFolderName)}
          />
        </div>
        {newFolderError && newFolderLinkUrl && (
          <StorageIdentityNotice message={newFolderError} linkUrl={newFolderLinkUrl} />
        )}
        {newFolderError && !newFolderLinkUrl && (
          <p style={{ color: "var(--danger)", margin: 0 }}>{newFolderError}</p>
        )}
        <div className="dialog-actions">
          <button className="btn" onClick={() => setNewFolderOpen(false)} disabled={creatingFolder}>
            Cancelar
          </button>
          <button
            className="btn btn-primary"
            disabled={creatingFolder || newFolderName.trim().length === 0}
            onClick={() => void createFolder(newFolderName)}
          >
            {creatingFolder ? "Creando…" : "Crear carpeta"}
          </button>
        </div>
      </Dialog>

      <Dialog
        open={renameTarget !== null}
        onClose={() => setRenameTarget(null)}
        title="Renombrar"
      >
        <div className="dialog-field">
          <label htmlFor="rename-name">Nombre</label>
          <input
            id="rename-name"
            autoFocus
            value={renameValue}
            disabled={renaming}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void confirmRename()}
          />
        </div>
        {renameError && renameLinkUrl && (
          <StorageIdentityNotice message={renameError} linkUrl={renameLinkUrl} />
        )}
        {renameError && !renameLinkUrl && (
          <p style={{ color: "var(--danger)", margin: 0 }}>{renameError}</p>
        )}
        <div className="dialog-actions">
          <button className="btn" onClick={() => setRenameTarget(null)} disabled={renaming}>
            Cancelar
          </button>
          <button
            className="btn btn-primary"
            disabled={
              renaming ||
              renameValue.trim().length === 0 ||
              renameValue.trim() === renameTarget?.name
            }
            onClick={() => void confirmRename()}
          >
            {renaming ? "Renombrando…" : "Renombrar"}
          </button>
        </div>
      </Dialog>

      <Dialog
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        title="Eliminar"
      >
        <p style={{ marginTop: 0 }}>
          ¿Eliminar &ldquo;{deleteTarget?.name}&rdquo;? Esta acción no se puede deshacer.
          {deleteTarget?.isDirectory && " Se eliminará también todo su contenido."}
        </p>
        {deleteError && deleteLinkUrl && (
          <StorageIdentityNotice message={deleteError} linkUrl={deleteLinkUrl} />
        )}
        {deleteError && !deleteLinkUrl && (
          <p style={{ color: "var(--danger)", margin: 0 }}>{deleteError}</p>
        )}
        <div className="dialog-actions">
          <button className="btn" onClick={() => setDeleteTarget(null)} disabled={deleting}>
            Cancelar
          </button>
          <button
            className="btn btn-danger"
            disabled={deleting}
            onClick={() => void confirmDelete()}
          >
            {deleting ? "Eliminando…" : "Eliminar"}
          </button>
        </div>
      </Dialog>

      <Dialog
        open={shareTarget !== null}
        onClose={() => setShareTarget(null)}
        title={`Compartir "${shareTarget?.name ?? ""}"`}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)" }}>
          <div>
            <p className="muted" style={{ marginTop: 0, marginBottom: "var(--space-2)" }}>
              Accesos vigentes
            </p>
            {sharesLoading && <Skeleton variant="text" height="24px" />}
            {!sharesLoading && sharesError && sharesErrorLinkUrl && (
              <StorageIdentityNotice message={sharesError} linkUrl={sharesErrorLinkUrl} />
            )}
            {!sharesLoading && sharesError && !sharesErrorLinkUrl && (
              <p style={{ color: "var(--danger)", margin: 0 }}>{sharesError}</p>
            )}
            {!sharesLoading && !sharesError && shares.length === 0 && (
              <p className="muted" style={{ margin: 0 }}>
                Todavía no se compartió este elemento.
              </p>
            )}
            {!sharesLoading && !sharesError && shares.length > 0 && (
              <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: "var(--space-2)" }}>
                {shares.map((s) => (
                  <li
                    key={s.id}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: "var(--space-2)",
                      padding: "var(--space-2)",
                      border: "1px solid var(--border)",
                      borderRadius: "8px",
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 600 }}>
                        {s.mode === "LINK" ? "Link público" : "Compartido internamente"}
                      </div>
                      <div className="muted" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {s.mode === "LINK"
                          ? s.linkUrl
                          : (s.targetUserName ?? s.targetSectorName ?? "Destinatario")}
                        {s.expiresAt && ` · vence ${new Date(s.expiresAt).toLocaleDateString()}`}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-outline"
                      disabled={revokingShareId === s.id}
                      onClick={() => void revokeShare(s.id)}
                    >
                      {revokingShareId === s.id ? "Revocando…" : "Revocar"}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div style={{ borderTop: "1px solid var(--border)", paddingTop: "var(--space-3)" }}>
            <p className="muted" style={{ marginTop: 0, marginBottom: "var(--space-2)" }}>
              Compartir de nuevo
            </p>
            <div className="segmented" role="group" aria-label="Modo de compartir" style={{ marginBottom: "var(--space-3)" }}>
              <button
                type="button"
                className={`segmented-btn${shareMode === "LINK" ? " is-active" : ""}`}
                onClick={() => setShareMode("LINK")}
              >
                Link público
              </button>
              <button
                type="button"
                className={`segmented-btn${shareMode === "INTERNAL" ? " is-active" : ""}`}
                onClick={() => setShareMode("INTERNAL")}
              >
                Alguien de genwork
              </button>
            </div>

            {shareMode === "LINK" ? (
              <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)" }}>
                <div className="dialog-field">
                  <label htmlFor="share-password">Contraseña (opcional)</label>
                  <input
                    id="share-password"
                    type="password"
                    value={sharePassword}
                    disabled={creatingShare}
                    onChange={(e) => setSharePassword(e.target.value)}
                  />
                </div>
                <div className="dialog-field">
                  <label htmlFor="share-expires">Vence el (opcional)</label>
                  <input
                    id="share-expires"
                    type="date"
                    value={shareExpiresAt}
                    disabled={creatingShare}
                    onChange={(e) => setShareExpiresAt(e.target.value)}
                  />
                </div>
              </div>
            ) : (
              <div className="dialog-field">
                <label htmlFor="share-email">Email de la persona en genwork</label>
                <input
                  id="share-email"
                  type="email"
                  placeholder="nombre@genwork.com"
                  value={shareTargetEmail}
                  disabled={creatingShare}
                  onChange={(e) => setShareTargetEmail(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && void createShare()}
                />
              </div>
            )}

            {newShareLink && (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "var(--space-2)",
                  marginTop: "var(--space-2)",
                  padding: "var(--space-2)",
                  background: "var(--hover-soft)",
                  borderRadius: "8px",
                }}
              >
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 }}>
                  {newShareLink}
                </span>
                <button
                  type="button"
                  className="icon-btn"
                  title="Copiar link"
                  aria-label="Copiar link"
                  onClick={() => copyShareLink(newShareLink)}
                >
                  {linkCopied ? <Check size={16} /> : <Copy size={16} />}
                </button>
              </div>
            )}

            {createShareError && createShareLinkUrl && (
              <StorageIdentityNotice message={createShareError} linkUrl={createShareLinkUrl} />
            )}
            {createShareError && !createShareLinkUrl && (
              <p style={{ color: "var(--danger)", margin: "var(--space-2) 0 0" }}>{createShareError}</p>
            )}

            <div className="dialog-actions">
              <button
                className="btn btn-primary"
                disabled={
                  creatingShare ||
                  (shareMode === "INTERNAL" && shareTargetEmail.trim().length === 0)
                }
                onClick={() => void createShare()}
              >
                {creatingShare ? "Compartiendo…" : "Compartir"}
              </button>
            </div>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
