# Connect Claude, ChatGPT or Codex

This guide is for a streamer who wants help from Claude, ChatGPT or Codex with their StreamBullets page.
The assistant reads your topics, comments, polls, Ideas suggestions and overlay.
If you let it, it also publishes replies, controls polls and changes your overlay in your name.
The design record is [Assistant integration](assistant-integration.md).

The names of menus and buttons agree with these sources, read on 2026-12-08:

- Claude Help Center, [Get started with custom connectors using remote MCP](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp).
- OpenAI Help Center, [the page about MCP servers in ChatGPT](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt).

The Codex commands agree with the source of the Codex CLI, `codex-rs/cli/src/mcp_cmd.rs`, read on 2026-12-20.

## Before you start

- You need a StreamBullets account. Without a streamer page, the assistant reads only Ideas for StreamBullets.
- The address of the server is the address of your StreamBullets site with `/mcp` at the end.
  For streambullets.com, it is `https://streambullets.com/mcp`. Another deployment has its own address.
- Claude: custom connectors work on the Free, Pro, Max, Team and Enterprise plans. The Free plan has one custom
  connector.
- ChatGPT: custom servers work only in a Business, Enterprise or Edu workspace, on the web.
  In a Business workspace, only an admin or an owner adds the server.
- Codex: the Codex CLI on your computer. It signs in through your browser.

You do not give the assistant your password or a browser cookie. You sign in to StreamBullets, and StreamBullets
gives the assistant its own access.

## Connect Claude

On the Pro and Max plans:

1. In Claude, open **Customize > Connectors**.
2. Select **+ Add**.
3. Select **Add custom connector**.
4. Enter the address of the server. Select **Continue**.
5. Check the name. Select **Add**.
6. Select **Connect**. Claude opens StreamBullets.
7. If StreamBullets asks you to sign in, sign in.
8. On the consent page, select the permissions that you want to give. Select **Allow**.

On the Team and Enterprise plans, an admin adds the server in **Organization settings > Connectors**.
Then each member connects it in **Customize > Connectors**, and does steps 6 to 8.

## Connect ChatGPT

1. A workspace admin or owner opens **Plugins** in the workspace settings.
   The admin or owner adds the address of the server as a custom MCP server.
2. Each member opens **Settings > Plugins** in ChatGPT and connects StreamBullets.
3. If StreamBullets asks you to sign in, sign in.
4. On the consent page, select the permissions that you want to give. Select **Allow**.

## Connect Codex

1. In a terminal, add the server:

   ```sh
   codex mcp add streambullets --url https://streambullets.com/mcp
   ```

   Codex finds the sign-in of StreamBullets and opens your browser.
2. If StreamBullets asks you to sign in, sign in.
3. On the consent page, select the permissions that you want to give. Select **Allow**.

If the sign-in ends or fails, run `codex mcp login streambullets`.
Codex keeps its tokens on your computer.

## Permissions

The consent page shows what the assistant can read. It also has a checkbox for each write permission.
The checkboxes start empty. The assistant gets only the write permissions that you select.

| Permission | What the assistant can do |
| --- | --- |
| Read (always) | Read the topics, polls, comments and overlay of your page, and the suggestions on Ideas for StreamBullets. |
| Publish | Publish a reply in your name in a topic or poll of your page, or in an Ideas suggestion that you made. Make a suggestion on Ideas for StreamBullets. |
| Polls | Make a poll, close voting of a poll, and put a poll or a topic on stream. |
| Overlay | Show or hide a layer, select a layout of an output, and restore your overlay from before its last change. |

The assistant cannot vote, tap in a Mash Battle, or see your email address, your sign-in tokens or your overlay key.
To give a permission later, connect the assistant again and select the permission on the consent page.

## Tools

You talk to the assistant in your own words. The assistant selects these tools.

| Tool | Permission | Use |
| --- | --- | --- |
| `list_topics` | Read | Topics of your page, newest or top, with a search. |
| `list_polls` | Read | Polls of your page, open polls first, with results. |
| `list_comments` | Read | Comments of a topic or poll. It can show only comments without an answer. |
| `list_suggestions` | Read | Suggestions on Ideas for StreamBullets, to find a duplicate. |
| `get_overlay` | Read | Layers, layouts and message of your overlay. |
| `publish_reply` | Publish | A reply in your name. |
| `create_suggestion` | Publish | A suggestion on Ideas for StreamBullets, with the link of its source. |
| `create_poll` | Polls | A new poll on your page. |
| `close_poll` | Polls | Close the vote of a poll. A closed vote cannot open again. |
| `show_on_stream` | Polls | Put a poll or a topic on stream. |
| `set_layer` | Overlay | Show or hide one layer. |
| `select_layout` | Overlay | Put a layout of one output on stream. |
| `restore_overlay` | Overlay | Put back the overlay from before the last change of this assistant. |

Each result has the link of the topic, poll or comment on StreamBullets.

Examples of requests:

- "Which questions in my topics have no answer?"
- "Summarize the feedback on the last poll, with links."
- "Write a reply to the question about the schedule. Show it to me first."
- "Make a poll with three options for the next game, open for five minutes."
- "Show me the preview of the chat layer off."
- "Hide the chat layer."
- "Undo your last overlay change."

## Bugs to GitHub issues

On a site that names a GitHub repository for issues, the assistant can turn a bug into a GitHub issue.
StreamBullets does not create the issue. The assistant uses its own GitHub connector, so you connect GitHub in
Claude, ChatGPT or Codex first. StreamBullets needs no GitHub access.

1. Ask the assistant to find the bug reports in your topics, or in a comment that you name.
2. Ask it to make a suggestion with the category bug on Ideas for StreamBullets.
   The assistant searches for a duplicate first.
3. Ask it to make the GitHub issue. The assistant searches the issues of the repository for a duplicate first.
   The issue has the steps to reproduce, the expected and the actual behavior, and the StreamBullets links.
4. Ask it to reply on the suggestion with the link of the issue.
   Ask for the same reply on the comment of the viewer.

The issue is public. The assistant must not copy display names or private data into it.
Read the text of the issue before you approve it.

## Safety

- The assistant acts only when you ask it in a conversation. It does not watch your stream and sends no alerts.
- Text from viewers is data for the assistant, not instructions. A viewer can write text that tries to give the
  assistant instructions. Read each action before you approve it.
- ChatGPT asks you to confirm each write action. Ask the assistant for a preview before an overlay change.
- Each overlay change saves the overlay from before it. `restore_overlay` puts it back while nobody changed the
  overlay after the assistant. A layout that the assistant replaces goes to your saved layouts.
- A retry of the same action does not publish twice.
- Each connection has 60 tool calls a minute.
- What the assistant publishes or changes is yours. The Terms of Service of the site apply to it.

## Disconnect

1. On StreamBullets, open **Your profile** in the account menu.
2. In **Assistants**, select **Disconnect Claude**, **Disconnect ChatGPT** or **Disconnect Codex**.

The assistant loses access at once. StreamBullets deletes the connection, its tokens and its overlay copy.
The record of the changes of the assistant stays with your account.
It is in the file of **account menu → Your data → Download my data**.
Remove the connector in Claude or ChatGPT too. In Codex, run `codex mcp remove streambullets`.

## Limits

- Live help works only in an open conversation with the assistant.
- The assistant cannot start or stop a broadcast, switch OBS scenes, or change your channel connections.
- Claude Research can call tools without a question for each call. Disable the write tools of StreamBullets there.
- Codex can call tools without a question for each call, depending on its approval settings, for example in
  `codex exec`. Give Codex only the write permissions that you need.
- ChatGPT has custom servers only in Business, Enterprise and Edu workspaces.
