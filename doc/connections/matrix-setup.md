# Matrix agent chat setup

Matrix lets you connect individual Paperclip agents to dedicated bot accounts on
your own homeserver. Invite a bot to a space and the agent can work in every room
of that space, including encrypted ones.

Matrix is a [chat channel](./tracks/chat-channel.md) behind the **Chat
connectors** experimental setting.

## Before you start

- Create one Matrix account for each agent. One account cannot serve two
  connections.
- Keep the Paperclip data directory on persistent storage. The bot's encryption
  keys are in `<instance root>/matrix-keys`. If you lose them, reconnect the bot
  with a new access token. The bot cannot read messages sent before that.
- A homeserver on a private network works, unless the Paperclip deployment is
  `authenticated` with `public` exposure.

Paperclip was tested against Synapse. Other homeservers, including matrix.org,
are not verified.

## Connect the bot

Open **Apps → Matrix → Connect**.

1. **Choose agent.** Select the agent that uses this bot.
2. **Connect bot.** Enter the homeserver address and an access token for the bot.
   Use a token from a session made only for Paperclip. The wizard shows a `curl`
   command that creates one. Do not copy the token from Element: that session
   already has its own encryption keys, and Paperclip refuses it.
3. **Connect your Matrix account.** Send the bot a direct message, then confirm
   that the account is yours. A message from an account that is not linked never
   starts work.
4. **Try it.** Send a request, or finish setup.

### When the wizard asks for the bot's password

An account that already uses encryption has a published identity. To verify its
new session, Paperclip needs the account password once. Paperclip does not store
the password. **This replaces the bot account's encryption identity**, so other
people can see a notice that it changed. Use an account made for the bot, not a
personal one.

## Spaces and rooms

Invite the bot to a space. It joins the space, then the rooms listed in it.

| Room | Result |
| --- | --- |
| Open to space members | The bot joins it. The agent can use it. |
| Invite-only | Settings shows **Invite the bot to this room to connect it**. Invite the bot and it joins. |
| Added to the space later | The bot joins it. |
| Removed from the space | The bot leaves it. |
| Bot removed from the space | The bot leaves the rooms it joined through the space. |

- Every joined room is enabled by default. Turn off a room in the connection's
  settings.
- You can also invite the bot to a single room or a direct chat.
- The bot accepts invitations only from its own homeserver.
- The bot does not act on messages sent before it joined a room.

## Conversations

- **Rooms:** mention the bot to start a task. The agent answers in a thread. You
  do not need to mention it again in that thread.
- **Direct chats:** each message continues the current task. A direct chat with
  more than two members is treated as a room.
- Edits, reactions, and files work in both encrypted and unencrypted rooms.
- An unlinked person gets no reply. Link them from the **Access** tab.
- Messages sent while the connection is paused are skipped after you resume.
- Messages sent while Paperclip is offline are read when it returns.

## Questions and approvals

Matrix has no buttons. The agent posts numbered choices and a linked person
answers with a number, for example `2`. To write your own answer in a room, use
your client's **Reply** on the question. Reviews that grant access to a tool,
secret, connection, or document stay in Paperclip, and the message links there.

## Encryption

- Paperclip encrypts messages and files in encrypted rooms. It never falls back
  to plain text after a room is encrypted.
- Paperclip ignores unencrypted messages in an encrypted room, because the
  homeserver could have forged them.
- Paperclip stores the text it receives as task comments. End-to-end encryption
  protects messages between Matrix clients and Paperclip, not inside Paperclip.
- The bot signs its own session, so clients that hide unverified devices still
  send it keys.
- One Paperclip server at a time holds the connection and its keys. If several
  servers share a database, they must also share the data directory.

## Troubleshooting

| Problem | Action |
| --- | --- |
| "did not accept this access token" | Create a new token with the command in the wizard. |
| "already has encryption keys" | The token's session was used before. Create a new token. |
| The connection needs attention | The token was revoked or the session was signed out. Reconnect with a new token. |
| Encryption support is not installed | Reinstall dependencies with install scripts enabled, so that `@matrix-org/matrix-sdk-crypto-nodejs` can download its native library. |

## Code locations

- Server: `server/src/services/chat-channels/matrix/`
- Wizard: `ui/src/pages/apps/chat/matrix/`
- Tests: `server/src/__tests__/matrix/`. They use an in-process homeserver. To run
  them against a disposable Synapse, set `PAPERCLIP_MATRIX_TEST_HOMESERVER_URL`
  and `PAPERCLIP_MATRIX_TEST_REGISTRATION_SECRET`.
