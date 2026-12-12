/** "1 days", "(1 images)", "1 missing images" -> singular nouns (PRD-0.2 D-14). */
export function singular(text: string): string {
  return text.replace(/\b1 ((?:[a-z]+ )?)([a-z]+?)s\b/g, "1 $1$2");
}
