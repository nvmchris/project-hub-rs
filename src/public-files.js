// Files served without a login: page assets, plus what Android needs to
// install the hub as an app (it fetches the manifest and icons without the
// session cookie). URL path -> file inside public/.
export const PUBLIC_FILES = {
  '/static/styles.css': 'styles.css',
  '/static/app.js': 'app.js',
  '/static/pwa.js': 'pwa.js',
  '/manifest.webmanifest': 'manifest.webmanifest',
  '/sw.js': 'sw.js',
  '/offline.html': 'offline.html',
  '/icons/icon-192.png': 'icons/icon-192.png',
  '/icons/icon-512.png': 'icons/icon-512.png',
  '/icons/icon-maskable-512.png': 'icons/icon-maskable-512.png',
};
