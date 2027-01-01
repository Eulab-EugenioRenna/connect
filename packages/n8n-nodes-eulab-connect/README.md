# n8n-nodes-eulab-connect

n8n community nodes for **EULAB Connect**: start a workflow when a WhatsApp event reaches EULAB Connect or a customer subscription changes, send WhatsApp messages from a workflow and read conversations (read only, text only).

> **Version 0.4.0.** The package contains the *EULAB Connect API* credential and the **EULAB Connect Trigger** and **EULAB Connect** (actions) nodes. It is not published on npm.
>
> The provisional package name is `n8n-nodes-eulab-connect` (it may become `@eulab/n8n-nodes-connect`).

## Subscription events

**Subscription Updated** (`billing.subscription.updated`) starts the workflow at every change of a subscription paid through EULAB Connect, **of every customer and application**. It needs a connection with the `n8n.billing` scope, which only an EULAB Connect administrator can create; the role is checked again at every delivery. No card data is sent. Fields: [OUTPUT.md](nodes/EulabConnectTrigger/OUTPUT.md).

## Operations of the EULAB Connect node

| Resource | Operations |
|---|---|
| Conversation | Get Many, Get Messages |
| Message | Send Text, Get Delivery Status, Withdraw |
| Permission | Verify |
| Session | Get Many |

**Conversation** reads what EULAB Connect has archived for the number of the connection: text only, newest first, never attachments. It needs a connection created with reading switched on by the administrator and a server with `N8N_READ_ENABLED=true`. It is **not available to AI agents**: the tool variant of the node does not offer it and refuses to run it.

## Installation (self-hosted n8n)

Community nodes can be installed on self-hosted n8n only; n8n Cloud accepts only verified nodes.

**From the n8n interface** (owner or admin):

1. Open **Settings → Community nodes**.
2. Select **Install**, enter `n8n-nodes-eulab-connect`, accept the risk notice and confirm.

**From the command line**, in the n8n user folder (usually `~/.n8n`):

```sh
mkdir -p ~/.n8n/nodes && cd ~/.n8n/nodes
npm install n8n-nodes-eulab-connect
# restart n8n
```

**Docker**: mount a folder as `/home/node/.n8n`, run the same `npm install` in its `nodes/` subfolder and restart the container.

**Before the package is published**, install a tarball built from this repository:

```sh
cd packages/n8n-nodes-eulab-connect
npm ci && npm run build && npm pack      # creates n8n-nodes-eulab-connect-0.4.0.tgz
cd ~/.n8n/nodes && npm install /path/to/n8n-nodes-eulab-connect-0.4.0.tgz
```

Requirements: n8n with community nodes enabled (`N8N_COMMUNITY_PACKAGES_ENABLED=true`, the default) and Node.js 20.15 or later.

## Credentials

Create a credential of type **EULAB Connect API**. It has a single field, **Connection String**.

1. In EULAB Connect open **Admin → Integrations → n8n** and create a connection for an installation and a WhatsApp number, confirming that its messages and phone numbers may be sent to your n8n server.
2. Copy the connection string. It is shown **once**; it expires (90 days by default) and can be rotated or revoked at any time.
3. Paste it in the credential and press **Test**: n8n calls `GET /v1/n8n/me` and reports the installation, the number and the expiry.

The string is a base64 encoding of `{ "apiUrl", "connectionId", "secret" }`. The secret is bound to this connection only: it is not the installation secret and not a personal token. Licenses, roles and functions are checked by EULAB Connect on every action, not by n8n.

When something is wrong the error explains why: connection revoked or expired, license expired, the person who created the connection lost the required role, daily sending limit reached, and so on.

> Anyone who can edit workflows in your n8n can use this credential. Keep n8n access restricted and revoke the connection in EULAB Connect if in doubt.

## Development

```sh
npm install
npm run lint      # @n8n/node-cli lint (includes the n8n Cloud compatibility rules)
npm run build     # compiles to dist/
npm test          # unit tests against a simulated EULAB Connect server
```

Layout:

| Path | Content |
|---|---|
| `credentials/EulabConnectApi.credentials.ts` | credential and Test button |
| `src/client/` | shared HTTP client for `/v1/n8n`, error mapping, API types |
| `nodes/EulabConnectTrigger/`, `nodes/EulabConnect/` | the two nodes |
| `test/` | tests (not published) |

The package has **no runtime dependencies**, as required by n8n for verified community nodes. HTTP is done through the transport passed to the client; nodes use `this.helpers.httpRequest` via `createN8nTransport`.

## License

MIT
