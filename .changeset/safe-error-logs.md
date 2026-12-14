---
"@omnidotdev/facet-api": patch
---

Server logs no longer record a prompt or a generated model when a database query fails. Failures are logged by their message and the database's own error, without the query's parameters.
