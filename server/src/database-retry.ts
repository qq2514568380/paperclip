/**
 * Transient connection codes, including wrapped Drizzle errors: postgres.js's
 * own codes, plus the Node socket codes it passes through when the TCP connect
 * or DNS lookup fails. A host with several addresses fails with an
 * AggregateError that carries the first attempt's code (for example ETIMEDOUT).
 * EPIPE is a query write to a pooled socket that the server or a proxy had
 * already closed.
 */
const transientDbConnectionCodes = new Set([
  "CONNECT_TIMEOUT",
  "CONNECTION_CLOSED",
  "CONNECTION_ENDED",
  "CONNECTION_DESTROYED",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EAI_AGAIN",
]);

function hasDbConnectionErrorCode(error: unknown, matches: (code: string) => boolean): boolean {
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && matches(code)) return true;
  }
  return false;
}

export function isTransientDbConnectionError(error: unknown): boolean {
  return hasDbConnectionErrorCode(error, (code) => transientDbConnectionCodes.has(code));
}

/**
 * postgres.js rejects every query issued after this process called
 * `sql.end()` with `CONNECTION_ENDED`. Unlike a dropped socket, it never comes
 * from the database or the network: the pool was ended locally.
 */
export function isEndedDbPoolError(error: unknown): boolean {
  return hasDbConnectionErrorCode(error, (code) => code === "CONNECTION_ENDED");
}

/**
 * Retry only an explicitly idempotent operation, such as a known read-only
 * lookup or receipt-protected synchronization. Neither a SQL prefix nor a
 * connection error message proves replay safety: a disconnected write may
 * already have committed. Callers own this proof for the entire callback.
 *
 * Two replays allow for a pool-wide recycle where the first replay draws
 * another stale socket. The pauses give the driver time to replace them.
 * Persistent failures still propagate after three total attempts.
 */
export async function retryIdempotentDatabaseOperation<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= 2 || !isTransientDbConnectionError(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
}

/** One retry for a complete, read-only lookup. Preserve the original error if
 * the transaction has already aborted and the retry only reports 25P02. */
export async function retrySkillBindingRead<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (first) {
    if (isEndedDbPoolError(first) || !(isTransientDbConnectionError(first)
      || hasDbConnectionErrorCode(first, (code) => code === "57014" || code === "55P03" || code.startsWith("08")))) {
      throw first;
    }
    try {
      return await read();
    } catch {
      throw first;
    }
  }
}

/** Drizzle appends bound values to its error message. Use the statement
 * separately and never serialize the driver error or the parameter array. */
export function databaseFailureDiagnostic(error: unknown): string | null {
  if (!(error instanceof Error) || !error.message.startsWith("Failed query:")) return null;
  const query = (error as Error & { query?: unknown }).query;
  const statement = (typeof query === "string" ? query : error.message.slice("Failed query:".length))
    .split(/\nparams:/i, 1)[0]?.trim() ?? "";
  const driver = error.cause;
  if (!(driver instanceof Error)) return null;
  const code = (driver as Error & { code?: unknown }).code;
  if (typeof code !== "string" || !(/^[A-Z0-9]{5}$/.test(code) || transientDbConnectionCodes.has(code))) return null;
  // PostgreSQL may quote an offending bound value in the first line.
  const reason = driver.message.split(/[\r\n]/, 1)[0]?.replace(/"[^"]*"|'[^']*'/g, "[redacted]");
  return `${code}: ${reason} — ${statement}`;
}
