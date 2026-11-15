// Registers the service worker that makes the hub installable as an app.
// Browsers only allow this on HTTPS (or localhost), so on a plain-HTTP
// address it is simply skipped and the hub works as a normal web page.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch((err) => {
    console.error('Service worker registration failed:', err);
  });
}
