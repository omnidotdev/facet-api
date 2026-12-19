---
"@omnidotdev/facet-api": patch
---

Rate limits now apply per client instead of being shared by everyone behind the proxy, counting IPv6 addresses by their /64 network.
