import { expect, it, vi } from "vitest";
import { databaseFailureDiagnostic, retrySkillBindingRead } from "../../database-retry.js";
import { nativeSessionFailureDisposition, nativeSessionFailureSourceCode } from "./native-session-executor.js";

const timeout = new Error("Failed query: select $1\nparams: private", {
  cause: Object.assign(new Error("statement timeout"), { code: "57014" }),
});

it("retries one read and preserves a timeout over an aborted transaction", async () => {
  const read = vi.fn().mockRejectedValueOnce(timeout).mockRejectedValueOnce(new Error("25P02"));
  await expect(retrySkillBindingRead(read)).rejects.toBe(timeout);
  expect(read).toHaveBeenCalledTimes(2);
  const recovered = vi.fn().mockRejectedValueOnce(timeout).mockResolvedValueOnce([]);
  await expect(retrySkillBindingRead(recovered)).resolves.toEqual([]);
});

it("keeps the database cause after exhaustion without the parameters", () => {
  const code = nativeSessionFailureSourceCode(timeout);
  expect(code).toBe("native_run_preparation_database_failed");
  expect(nativeSessionFailureDisposition(3, new Date(), code).failureCode).toBe(code);
  expect(databaseFailureDiagnostic(timeout)).toBe("57014: statement timeout — select $1");
  expect(databaseFailureDiagnostic(new Error("interrupted"))).toBeNull();
});
