# EULAB Connect Trigger: example output

One item per event. The fields at the top are ready to use; `payload` is the event exactly as EULAB Connect sent it. Fields that an event does not have are left out.

A text message received in a private chat (`message.received`), made-up data:

```json
{
	"eventId": "8f1c2b7e-4a55-4c0d-9d2a-1b6f3e9a7c10",
	"event": "message.received",
	"createdAt": "2026-12-26T10:00:01.000Z",
	"installationId": "0d9b7a52-7a3f-4f4e-8d3a-2f5c6b1e9a44",
	"sessionId": "c5a1f0de-93b2-4b7b-9f19-6a0c1d2e3f40",
	"archiveId": "b7e2c9a1-1d34-4e8f-a2b6-5c9d0e1f2a33",
	"chatId": "393330000001@c.us",
	"isGroup": false,
	"messageId": "4b0f6e2c-8c17-4d55-b0a3-9e7f1c2d3a55",
	"providerId": "false_393330000001@c.us_3EB0C767D26A1D",
	"direction": "in",
	"fromMe": false,
	"senderId": "393330000001@c.us",
	"senderName": "Mario Rossi",
	"recipientId": "393330000002@c.us",
	"messageType": "chat",
	"text": "Buongiorno, vorrei un preventivo",
	"hasMedia": false,
	"occurredAt": "2026-12-26T10:00:00.000Z",
	"payload": {
		"messageId": "4b0f6e2c-8c17-4d55-b0a3-9e7f1c2d3a55",
		"providerId": "false_393330000001@c.us_3EB0C767D26A1D",
		"sessionId": "c5a1f0de-93b2-4b7b-9f19-6a0c1d2e3f40",
		"archiveId": "b7e2c9a1-1d34-4e8f-a2b6-5c9d0e1f2a33",
		"chatId": "393330000001@c.us",
		"direction": "in",
		"fromMe": false,
		"senderId": "393330000001@c.us",
		"recipientId": "393330000002@c.us",
		"occurredAt": "2026-12-26T10:00:00.000Z",
		"kind": "chat",
		"body": {
			"text": "Buongiorno, vorrei un preventivo",
			"senderName": "Mario Rossi",
			"quotedText": null,
			"selectedButtonId": null,
			"mediaAvailable": false
		}
	}
}
```

Extra fields of the other events:

| Event                          | Fields                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------- |
| `message.interactive_response` | `selectedButtonId`, `text`                                                                        |
| `message.sent`                 | `outboxId`, `providerId`, `recipientId`                                                           |
| `message.ack`                  | `providerId`, `ack`, `deliveryStatus` (`error`, `pending`, `sent`, `delivered`, `read`, `played`) |
| `bot.step`, `bot.completed`    | `botNodeId`, `botRevision`, `answers`, `outcome`, `outboxId`                                      |
| `session.state`                | `sessionState` (`connected`, `qr`, `disconnected`, `closed`); no chat                             |
| `billing.subscription.updated` | `reason`, `appId`, `customerId`, `localTenantId`, `plan`, `status`, `access`, `currentPeriodEnd`, `cancelAtPeriodEnd`; no chat, no session |

`billing.subscription.updated` covers **every customer** and needs the `n8n.billing` scope. Here `installationId` is the one of the connection: identify the customer with `customerId` or `localTenantId`. `reason` is one of `checkout_completed`, `renewed`, `payment_failed`, `plan_changed`, `cancel_scheduled`, `cancel_reverted`, `canceled`, `reactivated`, `paused`, `resumed`, `contract`, `updated`. The whole subscription object is in `payload.subscription`; it carries no card data.

To answer whoever wrote, the **EULAB Connect** node reads `payload.chatId`.
