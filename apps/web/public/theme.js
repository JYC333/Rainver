// Applies the saved theme before first paint, so the app does not flash the
// dark default on a light-theme machine.
//
// A file rather than an inline <script> in index.html: the production CSP is
// `script-src 'self'`, which blocks inline scripts with no console warning that
// names the theme — so inline, this silently did nothing in production and
// worked in dev, where Vite serves no CSP.
try {
  if (localStorage.getItem('rainver:theme') === 'light') {
    document.documentElement.classList.add('theme-light')
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', '#f3f3f5')
  }
} catch (_) {
  /* private mode, or storage disabled: the default theme is correct enough */
}
