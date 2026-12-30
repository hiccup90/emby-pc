/**
 * Small FIFO gate for the main window's data requests.
 *
 * Every `emby_*` list/detail/search call is cheap for the server but a burst of
 * parallel rows and pages can still swamp a small Emby box. Images are left
 * alone: the WebView handles those itself. A slot is held until the underlying
 * promise settles, so a caller that gave up (route change, logout) cannot leak
 * the slot even though the IPC call itself cannot be aborted.
 */
export const REQUEST_CONCURRENCY = 6;

interface Waiter {
  run: () => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

let active = 0;
const waiting: Waiter[] = [];

function abortError(): Error {
  const error = new Error("请求已取消。");
  error.name = "AbortError";
  return error;
}

function pump(): void {
  while (active < REQUEST_CONCURRENCY && waiting.length > 0) {
    const next = waiting.shift();
    if (!next) return;
    if (next.signal && next.onAbort) {
      next.signal.removeEventListener("abort", next.onAbort);
    }
    active += 1;
    next.run();
  }
}

/**
 * Run `task` once a slot is free. An aborted signal that fires while the task
 * is still queued rejects immediately and frees its place in line; an aborted
 * task that already started keeps its slot until the IPC promise settles
 * (there is no way to cancel the backend call), but its result is ignored by
 * the caller's own cancellation checks.
 */
export function scheduleRequest<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }

    const waiter: Waiter = {
      signal,
      run: () => {
        let finished = false;
        const finish = (then: () => void) => {
          if (finished) return;
          finished = true;
          active -= 1;
          then();
          pump();
        };
        let result: Promise<T>;
        try {
          result = task();
        } catch (reason) {
          finish(() => reject(reason));
          return;
        }
        result.then(
          (value) => finish(() => resolve(value)),
          (reason) => finish(() => reject(reason)),
        );
      },
    };

    if (signal) {
      waiter.onAbort = () => {
        const index = waiting.indexOf(waiter);
        if (index >= 0) waiting.splice(index, 1);
        reject(abortError());
        // The aborted waiter occupied no slot while queued; running waiters
        // keep theirs until they settle.
      };
      signal.addEventListener("abort", waiter.onAbort, { once: true });
    }

    waiting.push(waiter);
    pump();
  });
}
