/**
 * Shared helpers for `--json` output.
 *
 * Contract for every command that uses these helpers:
 *   - stdout carries exactly one JSON document followed by a newline;
 *   - human-oriented notices go to stderr so they never corrupt the stream;
 *   - failures are reported as `{ "error": { "code": string, "message": string } }`
 *     on stdout, with a non-zero exit code set by the caller.
 */

export type JsonErrorBody = {
  error: {
    code: string;
    message: string;
  };
};

export function writeJson(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
}

export function toJsonError(error: unknown, code = "ERROR"): JsonErrorBody {
  let message: string;
  if (error instanceof Error) message = error.message;
  else if (typeof error === "string") message = error;
  else message = "Unknown error";
  const errCode =
    error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : code;
  return { error: { code: errCode, message } };
}

export function writeJsonError(error: unknown, code = "ERROR"): void {
  writeJson(toJsonError(error, code));
}
