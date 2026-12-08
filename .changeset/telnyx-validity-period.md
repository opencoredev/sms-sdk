---
"@opencoredev/sms-sdk": patch
---

Support `validityPeriodSec` in the `telnyx()` adapter by sending Telnyx's `validity_period_secs` field converted to milliseconds (with SDK bounds `1` to `9,007,199,254,740` seconds) and reserving `validity_period_secs` in `providerOptions.telnyx`.
