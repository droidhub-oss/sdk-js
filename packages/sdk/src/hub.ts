/** A tiny typed event hub: handlers per key, unsubscribe by calling what `on` returns. */
export class Hub<T> {
  private handlers = new Map<string, Set<(value: T) => void>>();

  on(key: string, handler: (value: T) => void): () => void {
    let set = this.handlers.get(key);
    if (!set) this.handlers.set(key, (set = new Set()));
    set.add(handler);
    return () => set.delete(handler);
  }

  emit(key: string, value: T): void {
    for (const handler of this.handlers.get(key) ?? []) {
      try {
        handler(value);
      } catch (err) {
        console.error("[droidhub] handler failed", err);
      }
    }
  }
}
