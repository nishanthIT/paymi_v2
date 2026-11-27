import api from '@/services/api';

/** Includes token restoration/interceptors, which Axios's socket timeout does not cover. */
// A cache miss includes current server authentication/security checks. The
// measured remote-DB path exceeds 7s; cancelling it then discarded valid hits.
// Local hits never enter this function. Retain a finite whole-request deadline.
export async function requestProduct<T>(url: string, params?: Record<string, unknown>, timeoutMs = 30000): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error('Product lookup timed out. Please try again.'), { code: 'PRODUCT_TIMEOUT' }));
      controller.abort();
    }, timeoutMs);
  });
  try {
    // Device/proxy HTTP caches can retain a previous 404. SQLite owns product
    // caching; a deliberate server fallback must actually recheck the server.
    // A query parameter also works with older deployments and avoids adding a
    // custom CORS header on web. Local hits never reach this request helper.
    return await Promise.race([api.get<T>(url, { params: { ...params, _fresh: Date.now() },
      signal: controller.signal, timeout: timeoutMs }).then(response => response.data), timeout]);
  } finally { clearTimeout(timer!); }
}

