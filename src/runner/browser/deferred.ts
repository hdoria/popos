// A promise settled from outside, by whatever Chrome says next. TypeScript's
// ES2023 doesn't have Promise.withResolvers yet.
export interface Deferred<T> {
  promise: Promise<T>;
  reject: (error: Error) => void;
  resolve: (value: T) => void;
}

export function deferred<T>(): Deferred<T> {
  const settle: Partial<Deferred<T>> = {};
  // oxlint-disable-next-line promise/avoid-new -- this is where one is made
  const promise = new Promise<T>((resolve, reject) => {
    settle.resolve = resolve;
    settle.reject = reject;
  });
  const { reject, resolve } = settle;
  if (!resolve || !reject) {
    throw new Error("A promise runs its body at once");
  }
  return { promise, reject, resolve };
}
