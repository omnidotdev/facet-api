---
"@omnidotdev/facet-api": patch
---

Harden the AI routes against abuse: rate limits key on the real client address from the edge (a client-set `X-Forwarded-For` no longer buys a fresh limit), the limiter evicts stale clients so memory stays bounded, and `/critique` refuses code past the code length cap and render images over 2 MB (`MAX_IMAGE_BYTES`). The billing webhook now refuses every request when `BILLING_WEBHOOK_SECRET` is unset instead of accepting unsigned calls
