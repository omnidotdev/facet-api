/**
 * Describe a failure for the logs without its message: a query error's message
 * carries the query parameters, which can name a person
 */
export const describeError = (err: unknown) => {
  const codeOf = (value: unknown) =>
    value && typeof value === "object" && "code" in value
      ? String(value.code)
      : undefined;

  return {
    name: err instanceof Error ? err.name : typeof err,
    code: codeOf(err) ?? (err instanceof Error ? codeOf(err.cause) : undefined),
  };
};
