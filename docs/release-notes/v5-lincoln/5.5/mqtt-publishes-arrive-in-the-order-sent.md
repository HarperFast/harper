---
section: 'MQTT'
---

### A Client's Messages to a Topic Arrive in the Order It Sent Them

A client that published several messages to one topic without waiting for each acknowledgement, which mqtt.js and most other clients do by default, could have them delivered out of order: each message is committed in its own transaction, and subscribers receive messages in commit order. Harper now starts a publish only once the same connection's previous publish to that topic has been committed or has failed, at every QoS and for retained messages too, so subscribers receive a client's messages to a topic in the order it sent them, as MQTT 5 requires. A connection's publishes to different topics, and other clients' publishes, still run concurrently, and a will is published after the client's earlier messages to its topic. A publish that never completes, such as one to a custom resource whose `publish()` never settles, now holds back that connection's later publishes to the same topic. See [Ordering and Distributed Delivery](/reference/v5/mqtt/overview#ordering-and-distributed-delivery) ([harper#4614](https://github.com/HarperFast/harper/issues/4614)).
