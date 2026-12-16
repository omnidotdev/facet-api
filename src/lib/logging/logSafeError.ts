import { DrizzleQueryError } from "drizzle-orm";

/**
 * What a failure may log: its name and message, except a failed query's,
 * whose message carries the query's parameters (a user's prompts and generated
 * models), so its underlying driver error is named instead
 */
export const logSafeError = (error: unknown): string => {
  if (!(error instanceof Error)) return "unknown error";

  if (error instanceof DrizzleQueryError) {
    return error.cause instanceof Error
      ? `failed query: ${error.cause.message}`
      : "failed query";
  }

  return `${error.name}: ${error.message}`;
};
