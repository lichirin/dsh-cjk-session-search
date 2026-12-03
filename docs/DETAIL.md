# CJK session search

Replaces the bundled session-search backend so the sidebar search box matches
Chinese, Japanese, and Korean message content.

## Why the bundled search misses Chinese

The shipped backend indexes session text with SQLite FTS5 and the `unicode61`
tokenizer. That tokenizer splits on whitespace and punctuation only, so a run of
Han characters between two punctuation marks becomes a single token. A sentence
like `这个报错是因为配置文件缺少字段` is indexed as **one** token, and a query such as
`配置` matches nothing. English and identifiers are unaffected because they are
already space-separated.

## What this plugin does

It provides the same `sessionQuery` service with a different ranking strategy:

- Matching is literal substring containment, case-insensitive, so it behaves
  identically in every script and needs no tokenizer.
- A multi-word query requires every whitespace-separated part to appear.
- Results are ranked by occurrence count, then by shorter document, then by
  recency, which mirrors the bundled ordering intent.
- Snippets are centered on the first match.

Only `searchSessions` and `searchEvents` are implemented here. Every exact read,
metadata filter, title snapshot, and lineage trace is inherited unchanged from
the official `@deepseek-ai/dsh-session-query` base class.

## Index

A derived SQLite database at `~/.dsh/session-search.db` holds extracted message
text. Indexing is incremental: a session is only re-read when its live log
length changed or its persistence revision moved. The index is disposable —
deleting the file rebuilds it on the next search.

A log is first replayed through the official validators, which supply
authoritative surface classification. Sessions written by older releases fail
that replay; those fall back to reading raw events and extracting text directly,
so an old transcript is still searchable. A session that cannot be read at all
is recorded once and skipped on later refreshes instead of being re-read on
every search.

Empty sessions — logs that contain only permission and sandbox events — produce
no documents and therefore no search results.

By default only conversational document types are indexed
(`user/message`, `assistant/message`, `tool/call`, `todo/write`). Tool results
account for roughly half of all text but are rarely what a user searches for.

## Configuration

```yaml
- id: cjk-session-search
  config:
    path: !!js dshHomePath('session-search.db')
    defaultLimit: 20
    maxLimit: 100
    snippetChars: 240
    types: ['user/message', 'assistant/message', 'tool/call', 'todo/write']
    warmOnStartup: true
```

`types` selects which event types become searchable. `warmOnStartup` builds the
index in the background at activation; set it to `false` to pay that cost on the
first search instead.

## Limitations

- Substring scanning reads every indexed row, so a very large history costs
  more per query than an FTS index would. On this machine roughly 93M characters
  answer a Chinese query in under 300 ms.
- Matching is literal: no fuzzy matching, stemming, or synonym expansion.
- The index stores extracted message text, so it duplicates content that already
  exists in the session logs.
