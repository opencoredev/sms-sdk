---
"@opencoredev/sms-sdk": patch
---

Keep sender values and message characters private in CLI diagnostics. Reuse validation and batch snapshots, hash keyed messages only for a configured store, and gradually clear expired results from the in-memory store. Outbound SMS requests no longer follow redirects.
