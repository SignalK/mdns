/**
 * Lower case for comparing names and TXT keys: only A to Z fold, every other
 * character is compared as it is (RFC 6762, section 16). toLowerCase() would
 * also fold letters like "É" or the Turkish "İ".
 */
export function foldCase(value: string): string {
  return value.replace(/[A-Z]+/g, (upper) => upper.toLowerCase())
}
