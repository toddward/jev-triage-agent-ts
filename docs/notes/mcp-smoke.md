# Gmail MCP smoke run

The one-off script was removed. It is available in Git history at `181149e`.

One run of `scripts/smoke_mcp.py` against `https://gmailmcp.googleapis.com/mcp/v1self`
with a `gmail.readonly` token. Raw output (shapes only, no values) was in `.smoke/shapes.txt`.

## Tools

The server lists 25 tools. The app calls three: `search_threads`, `get_thread`, `get_message`.
Every result came back with `structured_content` and one text block (the run didn't compare their contents).

## Params sent

- `search_threads`: `{"query": "in:inbox newer_than:1d", "pageSize": 5, "view": "THREAD_VIEW_MINIMAL"}`
  (the app sends `pageSize: 50`; `pageToken` for later pages)
- `get_thread`: `{"threadId": <id>, "messageFormat": "MINIMAL"}`
- `get_message`: `{"messageId": <id>, "messageFormat": "PLAIN_TEXT"}`

## Result shapes

A message in `search_threads` (`THREAD_VIEW_MINIMAL`) and `get_thread` (`MINIMAL`):

```
id: str            threadId: str      sender: str        toRecipients: [str]
date: str          subject: str       snippet: str       labelIds: [str]
historyId: str     internalDate: str  sizeEstimate: int  viewUrl: str
addressDisplayNames: [{displayName: str, emailAddress: str}]
```

`date` is ISO 8601 UTC with `Z`: `9999-99-99T99:99:99Z`. `toRecipients` holds plain strings.

- `search_threads`: `{nextPageToken: str, resultCountEstimate: str, threads: [{id: str, messageCount: int, messages: [message], viewUrl: str}]}`
- `get_thread`: `{id: str, messageCount: int, messages: [message], viewUrl: str}`
- `get_message` (`PLAIN_TEXT`): the message fields above plus `plaintextBody: str`

## Attachments (inferred, not observed)

The smoke message had no attachments. `get_message`'s schema says `PLAIN_TEXT` adds
`attachmentIds` and `attachments` when there are any. The `Attachment` type (in
`create_draft`'s schema) has `filename`, `mimeType`, `id`, `inline`, `content`. The app takes
attachment names from `attachments[].filename`, and none when `attachments` is absent.
