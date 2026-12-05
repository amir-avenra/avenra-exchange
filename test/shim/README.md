Offline stand-ins for decimal.js / express / pg, used ONLY by `npm test` when the real packages are
not installed (sandboxes without network). With `npm install` done, the real packages win and the
tests exercise the real thing.
