# Element references and attributes

Refs (`e1`) from `browser_snapshot` go stale after nav/DOM mutation/dialog close—re-snapshot or pass CSS/text selector.
- **Attributes:** `browser_evaluate { target:"e7", function:"(el)=>el.getAttribute('data-testid')" }` (`id`/`className`/`getComputedStyle`/`getBoundingClientRect`), or `browser_snapshot { boxes:true }`.
- **Selector order:** role+name → `data-testid` → stable id → structural CSS (no hashed classes).
- **Missing:** `browser_snapshot { depth:3 }` → `browser_wait_for { text:"…" }` → `browser_evaluate` `querySelector` → shadow DOM/cross-origin iframes via `browser_run_code_unsafe` (`locator`/`frameLocator`).
