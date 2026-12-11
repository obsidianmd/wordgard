let policy: any = null

/// @hidden
export function trustedHTML(html: string): string {
  let trustedTypes = typeof window == "object" && (window as any).trustedTypes
  if (!trustedTypes) return html
  // With the require-trusted-types-for CSP, Chrome will block
  // innerHTML, even on a detached document. This wraps the string in
  // a way that makes the browser allow us to use its parser again.
  if (!policy) {
    if (policy = trustedTypes.defaultPolicy)
      try { return policy.createHTML(html) } catch {}
    policy = trustedTypes.createPolicy("WordgardParser", {createHTML: (s: string) => s})
  }
  return policy.createHTML(html)
}

export function readHTML(html: string): HTMLElement {
  if (typeof document != "object" || !document.implementation)
    throw new Error("Trying to parse an HTML string in a non-browser context.")
  let detachedDoc = document.implementation.createHTMLDocument("title")
  let elt = detachedDoc.createElement("div")
  elt.innerHTML = trustedHTML(html)
  return elt
}

