# TorrentMQ

### Decentralised publish/subscribe messaging over WebRTC.

TorrentMQ is an experimental peer-to-peer messaging library that explores how a distributed message broker can operate without relying on a central server to route application messages.

Built on WebRTC DataChannels, TorrentMQ creates a partial mesh network between connected peers and provides an AMQP-inspired messaging abstraction with exchanges, queues, routing keys and message consumers.

Instead of sending every message through a central broker, messages are propagated across the peer network.

[![npm version](https://img.shields.io/npm/v/torrentmq.svg)](https://www.npmjs.com/package/torrentmq)
[![npm downloads](https://img.shields.io/npm/dt/torrentmq.svg)](https://www.npmjs.com/package/torrentmq)
[![License](https://img.shields.io/github/license/torrentmq/torrentmq)](LICENSE)

---

## Why TorrentMQ?

Traditional message brokers such as RabbitMQ and Redis typically rely on dedicated infrastructure to coordinate message delivery.

TorrentMQ explores an alternative architecture: distributing messaging responsibilities across a network of connected peers.

The project combines WebRTC peer-to-peer networking with familiar message broker concepts.

### Key features

- **Peer-to-peer messaging:** Direct communication using WebRTC RTCDataChannels.
- **Partial mesh networking:** Peers maintain a bounded set of neighbouring connections.
- **Publish/subscribe messaging:** Organise communication using named seeders and furrows.
- **Multiple routing modes:** Direct, fanout and topic-based message routing.
- **Distributed leadership:** ROOT and SHADOW roles with leader election and reconciliation.
- **Encrypted payloads:** AES-GCM encryption with ephemeral ECDH key exchange.
- **Cryptographic identities:** ECDSA P-256 identities for signing and authentication mechanisms.
- **Network-aware forwarding:** Peer selection based on WebRTC connection quality.
- **Message deduplication:** LRU caching to reduce duplicate message processing.

## Architecture

TorrentMQ consists of two main networking layers.

### 1. Signalling

TorrentMQ uses a lightweight WebSocket signalling server to facilitate peer discovery and coordinate the establishment of WebRTC connections between peers.

The signalling server is responsible for handling the initial connection handshake, including the exchange of SDP offers, SDP answers and ICE candidates required to establish WebRTC DataChannels.

The signalling server acts purely as a **signalling layer** and is not involved in application-level messaging. No application messages are transmitted through this layer. Its sole purpose is to help peers discover one another and establish direct connections.

### 2. Peer-to-peer messaging

Once WebRTC DataChannels have been successfully established, peers communicate directly with one another over the resulting peer-to-peer connections.

All application messaging takes place across these direct connections, without passing through the signalling server or relying on a central message broker.

This includes message publishing, delivery, routing and the exchange of network-level control information between connected peers.

By separating connection establishment from message transport, TorrentMQ keeps the signalling infrastructure independent of the messaging network itself. The signalling server facilitates the formation of the network, while the connected peers handle communication and message propagation.

### Network topology

TorrentMQ uses a partial mesh rather than connecting every peer directly to every other peer.

Each peer aims to maintain between 4 and 8 neighbouring connections by default, with network heuristics helping select connections based on observed quality.

## Core concepts

TorrentMQ uses terminology inspired by traditional AMQP message brokers.

| TorrentMQ     | Traditional messaging concept |
| ------------- | ----------------------------- |
| TorrentPeer   | Network node                  |
| TorrentSeeder | Exchange                      |
| TorrentFurrow | Queue                         |
| Plant         | Message consumer              |
| Routing key   | Message routing key           |
| ROOT          | Active leader                 |
| SHADOW        | Standby leader                |

### Seeders

A seeder represents a messaging exchange within the peer network.

Seeders support different routing strategies:

- `direct` - Route messages using matching routing keys.
- `fanout` - Broadcast messages to child furrows.
- `topic` - Route messages using wildcard patterns.

### Furrows

A furrow represents a queue attached to a seeder.

Consumers subscribe to furrows using `plant()` callbacks. Furrows can also bind to routing keys to filter incoming messages.

---

## Getting started

### Installation

```bash
npm install torrentmq
```

### Connecting a peer

```typescript
import { TorrentPeer } from "torrentmq";

const peer = new TorrentPeer({
  server_url: "wss://your-signalling-server.example.com/ws",
  min_cluster_size: 4,
  max_cluster_size: 8,
});
```

Each TorrentPeer represents a node participating in the peer network.

### Publishing a message

Create a seeder and publish a message:

```typescript
const seeder = peer.seeder("analytics", {
  type: "fanout",
});

await seeder.send({
  event: "USER_CLICK",
  userId: "usr_99",
  timestamp: Date.now(),
});
```

### Subscribing to messages

Create a furrow and register a consumer:

```typescript
const seeder = peer.seeder("analytics");

const furrow = seeder.furrow("analytics-worker");

const subscription = furrow.plant((message) => {
  console.log("Received message:", message.body);
});
```

To stop consuming messages:

```typescript
subscription.unplant();
```

### Topic-based routing

TorrentMQ supports AMQP-inspired topic routing.

```typescript
const seeder = peer.seeder("notifications", {
  type: "topic",
});

const furrow = seeder.furrow("email-worker");

furrow.bind("user.*.created");

furrow.plant((message) => {
  console.log("Routing key:", message.properties.routing_key);
  console.log("Message:", message.body);
});

await seeder.send(
  {
    userId: "usr_99",
    status: "pending",
  },
  {
    routing_key: "user.eu.created",
  },
);
```

The supported topic wildcards are:

- `*` matches exactly one segment.
- `#` matches zero or more segments.

---

## Message Acknowledgements

TorrentMQ supports message acknowledgements (ACKs), allowing consumers to explicitly confirm successful message processing.

When a message is acknowledged using msg.ack(), the consumer signals that it has successfully received and processed the message. Publishers can also register an on_ack callback to be notified when an acknowledgement is received.

### Publishing with acknowledgement callbacks

Pass an on_ack callback when publishing a message:

```typescript
seeder.send(
  { text, user: usr_name },
  {
    on_ack: () => console.log("Message acknowledged"),
  },
);
```

The callback is invoked when the corresponding message acknowledgement is received.

### Acknowledging consumed messages

By default, no_ack is set to true, meaning messages are not automatically acknowledged. Consumers must explicitly call msg.ack() after processing a message.

```typescript
furrow.plant({ no_ack: true }, (msg) => {
  console.log("Received message:", msg.body);

  msg.ack();
});
```

### Configuring acknowledgement behaviour

The no_ack option controls whether messages are acknowledged automatically after the consumer callback executes.

- `no_ack: true` - Manual acknowledgement. The consumer must explicitly call msg.ack().
- `no_ack: false` - Automatic acknowledgement. TorrentMQ calls msg.ack() immediately after the callback returns.

For example, with manual acknowledgement:

```typescript
furrow.plant((msg) => {
  console.log("Received message:", msg.body);

  if (typeof msg.body === "string") msg.ack();
});
```

Or with automatic acknowledgement:

```typescript
furrow.plant({ no_ack: false }, (msg) => {
  console.log("Received message:", msg.body);
});
```

### Acknowledgement semantics

Acknowledgements are based on individual peer delivery, not global delivery confirmation.

When a message is routed to multiple peers, the publisher considers the message acknowledged as soon as it receives an ACK from a single peer that is intended to receive that message.

TorrentMQ does not wait for acknowledgements from every intended recipient. This is an architectural limitation of its decentralised design because no single peer has a complete overview of the entire network or global knowledge of all message recipients and their delivery states.

Consequently, an acknowledgement confirms that at least one intended peer has acknowledged the message, not that every intended recipient has received or processed it.

> [!note]
> Message acknowledgements provide a mechanism for coordinating delivery and processing, but do not independently guarantee exactly-once delivery, global delivery confirmation or durable message persistence.

---

## Distributed architecture

### Leader election

Seeders and furrows maintain distributed leadership states.

- `ROOT` represents the active leader.
- `SHADOW` represents a standby peer.
- `WAITING` represents a peer waiting for leadership.

Peers monitor leader heartbeats and use term-based election logic to coordinate leadership changes.

The implementation also includes deterministic reconciliation when multiple peers claim leadership in the same term.

While a peer is in the `WAITING` state, outgoing messages are temporarily held in an unsent queue rather than immediately discarded. Once leadership has been established and the peer has verified the current root, queued messages can be processed and forwarded, helping minimise message loss during leadership transitions.

### Network-aware message forwarding

TorrentMQ implements Weighted K-Best Forwarding (W-KBF) to select candidate peers when propagating messages.

Peer connection quality is evaluated using metrics including:

- Round-trip time (RTT).
- Packet loss ratio.
- Network jitter.
- Available outgoing bitrate.

This is intended to make message propagation more network-aware than indiscriminate broadcasting.

---

## Security model

TorrentMQ uses browser Web Crypto APIs for its cryptographic operations.

The documented security mechanisms include:

- ECDSA P-256 identities.
- AES-GCM 256-bit payload encryption.
- Ephemeral ECDH key exchange.
- HKDF key derivation.
- HMAC-SHA256 message integrity mechanisms.

These mechanisms are intended to provide peer identity, message authenticity and encrypted payload exchange.

**Note:** TorrentMQ is experimental and has not been presented as an independently audited security implementation. Applications with sensitive data should independently assess its security properties before deployment.

---

## Project status

TorrentMQ is an experimental exploration of decentralised messaging over WebRTC.

The project investigates whether concepts traditionally associated with centralised message brokers can be implemented over a distributed peer-to-peer network.

It is not currently intended as a drop-in replacement for production messaging infrastructure such as RabbitMQ, Redis or Kafka.

There are still important areas to investigate, including:

- Message delivery guarantees.
- Peer disconnection and recovery.
- Offline message handling.
- Network partition reconciliation.
- Scalability under larger peer populations.
- Automated testing and reliability.

Contributions, architectural feedback and experimentation are welcome.

## Contributing

If you're interested in peer-to-peer networking, WebRTC or distributed systems, contributions and technical discussions are welcome.

Feel free to open an issue to discuss ideas, report bugs or propose improvements.
