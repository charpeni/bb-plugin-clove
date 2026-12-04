const pending = new Map<string, Promise<unknown>>();
export async function queue<T>(key: string, work: () => Promise<T>) {
  const next = (pending.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
  pending.set(key, next);
  try {
    return await next;
  } finally {
    if (pending.get(key) === next) pending.delete(key);
  }
}
