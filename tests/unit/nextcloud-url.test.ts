import { afterEach, describe, expect, it, vi } from "vitest";
import { NextcloudProvider } from "@/lib/storage/nextcloud";
import { nextcloudPublicUrl } from "@/lib/storage/nextcloud-url";

const internal = { NEXTCLOUD_URL: "http://nextcloud", NEXTCLOUD_HOST: "nube.example.com" };

describe("nextcloudPublicUrl — base que abre el navegador", () => {
  it("NEXTCLOUD_PUBLIC_URL manda, sin barra final", () => {
    const env = { ...internal, NEXTCLOUD_PUBLIC_URL: "https://archivos.example.com/nc/" };
    expect(nextcloudPublicUrl("http://nextcloud", env)).toBe("https://archivos.example.com/nc");
  });

  it("sin ella, la URL interna del despliegue se cambia por https://NEXTCLOUD_HOST", () => {
    expect(nextcloudPublicUrl("http://nextcloud/", { ...internal, NEXTCLOUD_PUBLIC_URL: "" })).toBe(
      "https://nube.example.com",
    );
  });

  it("un Nextcloud externo cargado en el panel conserva su URL", () => {
    expect(nextcloudPublicUrl("https://cloud.otra.com", internal)).toBe("https://cloud.otra.com");
  });

  it("sin variables públicas queda la URL de conexión", () => {
    expect(nextcloudPublicUrl("http://localhost:8081/", {})).toBe("http://localhost:8081");
  });
});

describe("NextcloudProvider.webUrl — link de «Abrir en Nextcloud»", () => {
  const provider = new NextcloudProvider({ url: "http://nextcloud", adminUser: "ncadmin", adminPassword: "x" });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("va por id de archivo sobre la base pública", async () => {
    vi.stubEnv("NEXTCLOUD_PUBLIC_URL", "https://nube.example.com");
    const fetchMock = vi.fn<(url: string) => Promise<Pick<Response, "status" | "text">>>(async () => ({
      status: 207,
      text: async () => "<d:multistatus><oc:fileid>4321</oc:fileid></d:multistatus>",
    }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(provider.webUrl("/genwork/Grupo/005-Mi Proyecto")).resolves.toBe("https://nube.example.com/f/4321");
    // A Nextcloud se le habla por la URL interna.
    expect(fetchMock.mock.calls[0][0]).toBe(
      "http://nextcloud/remote.php/dav/files/ncadmin/genwork/Grupo/005-Mi%20Proyecto",
    );
  });

  it.each([
    ["la carpeta no existe", async () => ({ status: 404, text: async () => "" })],
    ["Nextcloud no responde", async () => Promise.reject(new TypeError("fetch failed"))],
  ])("si %s, cae al link por ruta", async (_caso, impl) => {
    vi.stubEnv("NEXTCLOUD_PUBLIC_URL", "https://nube.example.com");
    vi.stubGlobal("fetch", vi.fn(impl));

    await expect(provider.webUrl("/genwork/Grupo/001-Test")).resolves.toBe(
      "https://nube.example.com/apps/files/?dir=%2Fgenwork%2FGrupo%2F001-Test",
    );
  });
});
