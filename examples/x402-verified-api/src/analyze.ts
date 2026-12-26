/**
 * The paid work. It has to be a pure function of its input, because Verity
 * re-executors check it by running the source below and comparing the result.
 */
export interface Input {
  text: string;
}

export function analyze(input: Input) {
  const words = input.text.trim().split(/\s+/).filter(Boolean);
  return {
    word_count: words.length,
    longest_word: words.reduce((longest, w) => (w.length > longest.length ? w : longest), ""),
  };
}

/** `analyze` as the function body the re-executors run; a test keeps the two
 * in step. Buyer and seller agree on this source: its hash is what the buyer
 * checks a submission against. */
export const FUNCTION_SOURCE = `const words = input.text.trim().split(/\\s+/).filter(Boolean);
return {
  word_count: words.length,
  longest_word: words.reduce((longest, w) => (w.length > longest.length ? w : longest), ""),
};`;

/** Rejects a bad request before any money moves. */
export function parseInput(body: string): Input | null {
  try {
    const value = JSON.parse(body) as { text?: unknown };
    return typeof value?.text === "string" && value.text.length <= 2000 ? { text: value.text } : null;
  } catch {
    return null;
  }
}
