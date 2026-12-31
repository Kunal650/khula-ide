/** A tiny observable state container. */

export class Store<T extends object> {
  #state: T;
  #watchers = new Set<() => void>();

  constructor(initial: T) {
    this.#state = initial;
  }

  get state(): Readonly<T> {
    return this.#state;
  }

  set(patch: Partial<T>): void {
    this.#state = { ...this.#state, ...patch };
    for (const notify of [...this.#watchers]) notify();
  }

  /** Calls `fn` now and whenever one of the picked values changes identity. */
  watch<R extends readonly unknown[]>(pick: (state: Readonly<T>) => readonly [...R], fn: (...values: NoInfer<R>) => void): () => void {
    let last: readonly unknown[] | undefined;
    const check = (): void => {
      const next = pick(this.#state);
      if (last && next.every((value, i) => Object.is(value, last![i]))) return;
      last = next;
      fn(...(next as unknown as NoInfer<R>));
    };
    this.#watchers.add(check);
    check();
    return () => this.#watchers.delete(check);
  }
}

/** Typed one-to-many notifications. */
export class Emitter<T> {
  #listeners = new Set<(value: T) => void>();

  on(fn: (value: T) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  emit(value: T): void {
    for (const fn of [...this.#listeners]) fn(value);
  }
}
