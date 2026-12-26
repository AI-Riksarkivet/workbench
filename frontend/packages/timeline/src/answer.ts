/** What a read of the app's answers: what it asked for, or why it did not come. `status` is the HTTP status, 0 where
 *  nothing answered; `detail` is said to the reader. */
export type Answer<T> = { ok: true; data: T } | { ok: false; status: number; detail: string };
