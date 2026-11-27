/** Storage/legacy recovery must not hold a scanner hostage. Late reads are ignored. */
export async function boundedLocal<T>(work: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try { return await Promise.race([work, new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), timeoutMs); })]); }
  finally { clearTimeout(timer!); }
}
