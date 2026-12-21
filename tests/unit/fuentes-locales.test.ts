import { existsSync, readFileSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";

// El build de Docker no puede depender de la red: next/font/google baja las
// fuentes al compilar y un corte hacía fallar `build-and-push`. Las fuentes
// viven en src/app/fonts/ y se cargan con next/font/local.
const layout = readFileSync("src/app/layout.tsx", "utf8");

/** `src` de cada llamada a localFont en el layout. */
const sources = [...layout.matchAll(/localFont\(\{[^}]*src:\s*"([^"]+)"/g)].map((m) => m[1]);

describe("fuentes del layout", () => {
  it("no usa next/font/google", () => {
    expect(layout).not.toMatch(/from "next\/font\/google"/);
    expect(layout).toMatch(/from "next\/font\/local"/);
  });

  it("mantiene las variables CSS de la interfaz y la mono", () => {
    expect(layout).toMatch(/variable: "--font-sans"/);
    expect(layout).toMatch(/variable: "--font-mono"/);
  });

  it("cada fuente local existe, es woff2 y trae su licencia OFL", () => {
    expect(sources).toEqual(["./fonts/Montserrat-latin.woff2", "./fonts/RobotoMono-latin.woff2"]);
    for (const src of sources) {
      const path = `src/app/${src.slice(2)}`;
      expect(existsSync(path), path).toBe(true);
      expect(statSync(path).size).toBeGreaterThan(10_000);
      // Firma de WOFF2: "wOF2".
      expect(readFileSync(path).subarray(0, 4).toString("latin1")).toBe("wOF2");
    }
    expect(existsSync("src/app/fonts/OFL-Montserrat.txt")).toBe(true);
    expect(existsSync("src/app/fonts/OFL-RobotoMono.txt")).toBe(true);
  });
});
