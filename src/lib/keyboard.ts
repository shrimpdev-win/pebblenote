/** WebView2 can report keyCode 229 on the final IME key even after compositionend. */
export function isComposingKey(event: { isComposing?: boolean; keyCode?: number }): boolean {
  return event.isComposing === true || event.keyCode === 229;
}
