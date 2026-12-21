---
'@directus/api': patch
---

Fixed the process crashing when Redis became unavailable because log stream publish failures were left as unhandled promise rejections
