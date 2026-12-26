/** Puts `value` on the clipboard and says whether that worked. Browsers offer
 * no clipboard on an insecure origin, and can refuse a write, so a caller has
 * to handle false. */
export async function copyText(
  value: string,
  clipboard: Pick<Clipboard, "writeText"> | undefined = globalThis.navigator?.clipboard
): Promise<boolean> {
  if (!clipboard) return false;
  try {
    await clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}
