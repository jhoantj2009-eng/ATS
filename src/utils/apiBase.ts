/**
 * Resuelve la URL de los endpoints del backend (/api/*).
 * En despliegues full-stack usa rutas relativas ("/api/...").
 * En despliegues estáticos (ej. GitHub Pages) permite apuntar a un servidor externo
 * mediante la variable VITE_API_BASE_URL si fue configurada en el build.
 */
export function resolveApiUrl(path: string): string {
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  const rawBase =
    typeof import.meta !== "undefined" && import.meta.env?.VITE_API_BASE_URL
      ? String(import.meta.env.VITE_API_BASE_URL).trim()
      : "";

  if (!rawBase) {
    return cleanPath;
  }

  return `${rawBase.replace(/\/+$/, "")}${cleanPath}`;
}

export function isLikelyStaticHost(): boolean {
  if (typeof window === "undefined") return false;
  const host = window.location.hostname.toLowerCase();
  const hasExternalApi = Boolean(
    typeof import.meta !== "undefined" &&
      import.meta.env?.VITE_API_BASE_URL &&
      String(import.meta.env.VITE_API_BASE_URL).trim()
  );
  if (hasExternalApi) return false;
  return host.endsWith(".github.io") || host.endsWith(".pages.dev");
}
