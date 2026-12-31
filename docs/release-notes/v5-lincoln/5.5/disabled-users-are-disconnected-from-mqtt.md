---
section: 'MQTT'
---

### Disabling or Dropping a User Closes Their MQTT Connections

Setting a user's `active` to `false`, or dropping the user, now closes the MQTT connections that user has open, and their last wills are not published. An MQTT 5 client is sent `DISCONNECT` with reason code `0x87` (Not authorized) first. See [When a User Is Disabled or Dropped](/reference/v5/mqtt/overview#when-a-user-is-disabled-or-dropped).
