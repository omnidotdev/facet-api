/**
 * Parse a request body that must be a JSON object
 * @returns The object, or null when the text is not JSON or not an object
 */
const parseJsonObject = <T extends object>(text: string): T | null => {
  try {
    const value: unknown = JSON.parse(text);

    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as T)
      : null;
  } catch {
    return null;
  }
};

export default parseJsonObject;
