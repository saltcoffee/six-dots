# SixDots

[English](README.md) · [简体中文](README.zh-CN.md)

**Rearrange your notes with a six-dot handle.**

SixDots brings Notion-style block actions to Obsidian. Drag a paragraph into place, move a list item together with its children, or change formatting from a small menu beside your text.

## What you can do

- **Drag blocks to reorder them.** Move paragraphs, individual headings, quotes, callouts, and fenced code blocks within a note.
- **Keep lists together.** Reorder sibling items without leaving their nested content behind. Ordered lists keep their starting number.
- **Exchange entire sections.** Move a heading with its body and subheadings past an adjacent section at the same level and within the same parent, after checking a preview.
- **Move several blocks at once.** Select a continuous run of text and move every complete top-level block or list sibling it touches up or down as one group, after checking a preview.
- **Change formatting in place.** Open **Turn into…** from the block menu to convert supported blocks between plain text, headings, bullet points, tasks, quotes, and callouts—including unwrapping standard callouts back to quotes or plain text, and unwrapping simple top-level bullet or task items back to plain text.
- **Duplicate or delete blocks.** Duplicate a block (including a list-item subtree) directly below the original, or delete it while keeping surrounding blank lines, frontmatter, and ordered-list numbering consistent.
- **Copy a block link.** Reuse a native block ID or explicitly create one for the selected block.
- **Extract to a new note.** Move an eligible paragraph or list-item subtree into a new note and leave a link behind, with vault folder autocomplete in both the extraction dialog and settings.
- **Work from the keyboard.** Open block actions or use commands for common actions. Choose your own shortcuts.

## Getting started

1. Open a Markdown note in **Live Preview** or **Source mode**.
2. On desktop, hover beside a supported block. On phones and tablets, tap the text to place the cursor; the handle follows the cursor.
3. **Click or tap** the handle for block actions. To reorder, drag with a mouse, or hold the handle for about **350 ms**, then drag with a finger.

A wrapped paragraph is one block. A parent list item includes its children. The insertion line shows an allowed destination; press **Esc** to cancel. Moves and formatting changes can be undone normally.

Switching or renaming a note invalidates its open actions and pending drag. Start again in the current note. If extraction cannot confirm whether a note was created, its feedback keeps the target path available; inspect the source and destination before starting another extraction.

For keyboard access, open the command palette and search for **SixDots: Open block actions**. Other commands duplicate or delete the current block, move blocks up or down, convert to a task or callout, copy a block link, and extract to a new note. No shortcuts are assigned by default.

For a section, open its heading menu and choose **Move section up/down**, or use the matching command. Review both titles, line ranges, line counts, subheadings, folded-content warning, and the resulting order, then confirm. Source and target may stay folded. Cancel or Esc leaves the note untouched. Moving the editor cursor, editing, folding, switching views, renaming the note, or leaving the app expires an open preview; start again. Legacy block moves prepare automatically with a visible Cancel control and Esc support.

## Installation

Open **Settings → Community plugins → Browse**, search for **SixDots**, then install and enable it. Also can install from GitHub Releases below.

1. Download `main.js`, `manifest.json`, and `styles.css` from [Releases](https://github.com/saltcoffee/six-dots/releases), or extract the `six-dots` folder from the release zip.
2. Put those files in `<your vault>/.obsidian/plugins/six-dots/`.
3. Restart Obsidian and enable **SixDots** under **Settings → Community plugins**.

## Settings

| Setting | Default | What it changes |
| --- | --- | --- |
| Enable drag and drop | On | Turn dragging off while keeping menus and commands. |
| Show handle | On hover on desktop; at cursor on mobile | Desktop can switch modes. Mobile always follows the cursor. |
| Default callout type | Note | Choose Note, Info, Tip, or Warning. |
| Extraction folder | Same as source | Use an existing vault folder, or `/` for the vault root. |

The interface uses Chinese when Obsidian is set to a Chinese locale. Every other language uses English.

## Privacy

SixDots works locally. It requires no account, makes no network requests, collects no telemetry, and does not access files outside your vault. Settings are stored with the plugin. Clipboard writes occur only when you choose a copy action.

## Support development

SixDots is free to use. If you find it useful, you are welcome to voluntarily tip to support development.

<table>
  <tr>
    <th><img src="assets/wechat.svg" width="22" height="22" alt="WeChat Pay icon"> WeChat Pay</th>
    <th><img src="assets/alipay.svg" width="22" height="22" alt="Alipay icon"> Alipay</th>
  </tr>
  <tr>
    <td><a href="assets/wechat-donate.jpg"><img src="assets/wechat-donate.jpg" width="220" alt="WeChat Pay donation QR code"></a></td>
    <td><a href="assets/alipay-donate.jpg"><img src="assets/alipay-donate.jpg" width="220" alt="Alipay donation QR code"></a></td>
  </tr>
</table>

## Feedback and contributions

[Report a bug or suggest a feature](https://github.com/saltcoffee/six-dots/issues). Include your Obsidian and SixDots versions and a small example without private information. Developers can find setup instructions in [Contributing](CONTRIBUTING.md).

Source code is available under the [MIT License](LICENSE). SixDots is an independent project. Payment-service marks belong to their owners; see [third-party notices](THIRD_PARTY_NOTICES.md).
