# Site pages

Static pages that live outside the extension package.

- `uninstall.html` - shown after SideSavant is removed. It is intentionally
  quiet: a thank-you, a link home, no survey and no tracking.
- `fonts/` - the Timeless faces the page loads locally.

## Wiring the uninstall page

Chrome can only open a normal web URL after an extension is uninstalled; a
`chrome-extension://` page no longer exists at that point. Host this folder on
any static origin, then set `UNINSTALL_URL` in
`extension/background/background.js` to the full `https://…/uninstall.html`
URL and reload the extension.

Until then `UNINSTALL_URL` is empty and no uninstall page is registered.
