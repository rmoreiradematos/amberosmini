import { QueryClient, useMutation, useQuery } from "@tanstack/react-query";

export const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 2_000, refetchOnWindowFocus: false } } });

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, { ...init, headers: { "Content-Type": "application/json", ...init?.headers } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((json as { error?: string }).error ?? res.statusText);
  return json as T;
}

export const api = {
  get: <T = any>(path: string) => request<T>(path),
  post: <T = any>(path: string, body?: unknown, init?: RequestInit) =>
    request<T>(path, { ...init, method: "POST", body: JSON.stringify(body ?? {}) }),
  patch: <T = any>(path: string, body?: unknown) => request<T>(path, { method: "PATCH", body: JSON.stringify(body ?? {}) }),
  /** Multipart upload: do not set Content-Type so the browser adds the boundary. */
  upload: async <T = any>(path: string, form: FormData): Promise<T> => {
    const res = await fetch(`/api${path}`, { method: "POST", body: form });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((json as { error?: string }).error ?? res.statusText);
    return json as T;
  },
};
export function useApi<T = any>(path: string | null, opts?: { refetchInterval?: number }) {
  return useQuery<T>({ queryKey: [path], queryFn: () => api.get<T>(path!), enabled: !!path, refetchInterval: opts?.refetchInterval });
}

/** Errors go to an in-app modal (mounted by ConfirmProvider), never to the browser's alert(). */
const errorListeners = new Set<(message: string) => void>();
export function onAppError(fn: (message: string) => void) {
  errorListeners.add(fn);
  return () => {
    errorListeners.delete(fn);
  };
}
export function reportError(e: unknown) {
  const message = e instanceof Error ? e.message : String(e);
  if (errorListeners.size) errorListeners.forEach((fn) => fn(message));
  else console.error(message);
}

/** Every write invalidates everything: small app, always-consistent screens. */
export function useAction<TVars = void, TRes = any>(fn: (v: TVars) => Promise<TRes>, onDone?: (r: TRes) => void) {
  return useMutation({
    mutationFn: fn,
    onSuccess: async (r) => {
      await queryClient.invalidateQueries();
      onDone?.(r);
    },
    onError: (e) => reportError(e),
  });
}

export const usd = (n: number | null | undefined, digits = 0) =>
  n == null ? "—" : n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: digits, minimumFractionDigits: digits });

export const num = (n: number) => n.toLocaleString("en-US");

export const shortDate = (iso: string | null | undefined) =>
  iso ? new Date(`${iso.slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }) : "—";

export function ago(ts: string | Date) {
  const s = Math.round((Date.now() - new Date(ts).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
