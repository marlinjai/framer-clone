# Lumitra Sites Agent Plugin

An [Agent Plugin](https://agent-plugins.org/) (v1.0.0) that lets an AI agent build, edit and publish
websites in [Lumitra Sites](https://app.lumitra.co), the visual website editor at app.lumitra.co.
The agent reads a site, writes it in small validated batches on a version lock (so it never
overwrites a person editing the same site), checks the preview in a browser, and publishes only
when the person asks and approves it themselves.

It ships five components, discovered at the fixed locations the spec defines:

| Component | Path | What it does |
|---|---|---|
| Skill `build-a-site` | `skills/build-a-site/SKILL.md` | From a brief to a checked draft: design direction, vocabulary, structure, small batches, the preview at every breakpoint, publish only when asked. |
| Skill `edit-a-site` | `skills/edit-a-site/SKILL.md` | Targeted changes to an existing site: read first, outline, targeted batches, verify. |
| Skill `redesign-a-site` | `skills/redesign-a-site/SKILL.md` | Screenshot every breakpoint, critique, revise in passes, look again. |
| Skill `work-on-a-branch` | `skills/work-on-a-branch/SKILL.md` | Larger work on a branch, a hidden copy of the site's draft: create it, work there, stay current with the site, hand over the preview and review links, merge only when asked. For companies with site branches switched on. |
| MCP server `lumitra-sites` | `mcp.json`, `.mcp.json` | The remote Lumitra Sites server at `https://app.lumitra.co/api/mcp` (Streamable HTTP). Nothing runs on your machine. |

## Tools

| Tool | What it does |
|---|---|
| `list_sites` | The sites of your company: id, name, status, last change, address. |
| `get_site` | A site's pages, breakpoints, theme tokens, components, address and current version. |
| `get_page` | An outline of one page with node ids and styles per breakpoint, in parts for long pages. |
| `describe_vocabulary` | How to write: the batch operations, the node format, tags, fonts, motion, and a site's own breakpoints, tokens and components. |
| `create_site` | A new, empty draft site with one home page. |
| `apply_batch` | Up to 200 edit operations in one all or nothing write, on the version you read. |
| `announce_sections` | Placeholders in the open editor for the sections you are about to write; writes nothing. |
| `clear_sections` | Removes the placeholders of a plan you announced. |
| `generate_page` | A page or section drafted from a brief by the editor's own generator. |
| `find_images` | Credited stock photos (Unsplash), with the props that place them. |
| `preview_url` | The editor preview link of the draft. |
| `publish` | Publish the draft, with the person's approval. |
| `list_revisions` | The published versions of a site, and which one is live. |
| `rollback` | Serve an earlier published version again, with the person's approval. |
| `list_products` | The products a site's shop sells: title, kind, status, variant count, price range in cents, stock. Read only. |
| `get_product` | One shop product with its options, variants, prices in cents, stock, tax class and images. Read only. |
| `create_product` | Adds a product or service to the site's shop catalogue, as a draft by default. Needs an owner or admin key and your own `idempotencyKey`; a repeat with the same key answers the same product. |
| `update_product` | Changes a product's fields or status (draft, published, archived). Only the site's own products. |
| `set_product_options` | Sets a product's options (at most three) and so its variants; values named as before keep their prices, stock and SKUs. |
| `update_variant` | Changes one variant's SKU, barcode, price, compare-at price, stock tracking or backorder. |
| `adjust_stock` | Books a stock change for one variant (units in or out) in the stock ledger. Needs your own `idempotencyKey`; a repeat books nothing again. |
| `set_stock` | Sets one variant's available stock to a count, as after a stocktake. |

### Branch tools

A branch is a hidden copy of a site's draft: the agent works there, a person reviews it, and only
a merge brings it into the site. Site branches are switched on per company. While they are off for
your company, the server does not list these tools and the agent works on the site directly; the
`work-on-a-branch` skill checks for `create_branch` before it uses any of them.

| Tool | What it does |
|---|---|
| `list_branches` | A site's open branches with their state, and the most recently merged or discarded ones. |
| `create_branch` | A branch of a site: a copy of its draft as it is now. Its id is a site id for every read and write tool. |
| `branch_status` | What a branch changes, whether the site changed since, conflicts, and whether it can be merged. |
| `update_branch` | Brings the site's changes into the branch; conflicts come back as a list to answer. |
| `request_review` | Marks the branch ready and answers the preview and review links for the person. |
| `merge_branch` | Merges the branch into the site's draft, with the person's approval. Publishes nothing. |
| `discard_branch` | Discards a branch this key created. |

### Custom code tool

Custom code is a person's own HTML and JavaScript, run in a sandboxed frame on the published page.
While the server does not offer custom code, it does not list this tool. An agent never stores
custom code: it proposes it, and a person who may manage custom code reads it in the editor and
accepts it.

| Tool | What it does |
|---|---|
| `propose_custom_code` | Proposes custom code as a new block, only when the person asked for custom code; a person accepts it in the editor. |

## Before you start: a company API key

The server acts for one company: the company your API key belongs to. Keys come from
[auth.lumitra.co](https://auth.lumitra.co), Lumitra's sign-in service, not from the editor:

1. Sign in at auth.lumitra.co and open your company's settings, then **API Keys**.
2. Create a key with the **owner** or **admin** role. A key with the member role reaches no sites
   workspace, so every call with it is refused.
3. Give it the **`sites`** grant (the app it may use). Lumitra Sites must also be enabled for your
   company; while it is not, calls answer `sites_not_enabled`.
4. Copy the key once into your password manager or secrets store. Never paste it into a chat with
   an agent, into a repository or into a shared file.

Then set it in the environment that launches your agent client:

```bash
export LUMITRA_SITES_API_KEY="..."   # read from your secrets store, not typed into history
```

## Install

### Claude Code (plugin, recommended)

This repository is a plugin marketplace of one:

```
/plugin marketplace add marlinjai/lumitra-sites-plugin
/plugin install lumitra-sites@lumitra-sites
```

That installs the four skills and the server entry in `.mcp.json`:

```json
{ "type": "http", "url": "https://app.lumitra.co/api/mcp", "headers": { "Authorization": "Bearer ${LUMITRA_SITES_API_KEY}" } }
```

Claude Code expands `${LUMITRA_SITES_API_KEY}` from its own environment each time it connects, so
the key is never written into a configuration file. Start Claude Code from a shell where the
variable is set.

**When the variable is not set,** Claude Code still loads the server, shows a missing-variable
warning for it in `claude mcp list`, and sends the text `${LUMITRA_SITES_API_KEY}` itself as the
key. The server answers that with 401 `a valid company API key is required`, so every tool call
fails until you set the variable and restart Claude Code. Nothing else is sent.

### Claude Code (server only, without the skills)

```bash
claude mcp add --transport http lumitra-sites https://app.lumitra.co/api/mcp \
  --header "Authorization: Bearer $LUMITRA_SITES_API_KEY"
```

Here your shell expands the variable when you run the command, so the key itself is stored in
Claude Code's configuration file in plain text. The plugin does not do that, which is why it is
the recommended path. If you use this form, add `--scope user` or `--scope local` (the default),
never `--scope project`, which writes the key into the repository's `.mcp.json`.

### Cursor and other clients that send a header

Any MCP client that connects to a Streamable HTTP server and can send an `Authorization` header
works. In Cursor (`~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "lumitra-sites": {
      "url": "https://app.lumitra.co/api/mcp",
      "headers": { "Authorization": "Bearer ${env:LUMITRA_SITES_API_KEY}" }
    }
  }
}
```

and copy the `skills/` directories to where the client looks for Agent Skills. Variable syntax
differs per client (`${VAR}` in Claude Code, `${env:VAR}` in Cursor); a client that does not
expand it sends the literal text and gets the 401 described above.

### Clients that sign in with OAuth

claude.ai connectors and Claude Desktop's connectors sign in with OAuth. The Lumitra Sites server
accepts a company API key only and offers no OAuth sign-in yet, so those clients cannot connect
for now.

### Any other Agent Plugins client

Point the client's "add plugin from directory" flow at the repository root: `plugin.json` and
`mcp.json` are the [agent-plugins.org](https://agent-plugins.org/) 1.0.0 manifests (the server as
`streamable-http`), and `.claude-plugin/` plus `.mcp.json` are the Claude Code equivalents of the
same thing.

## How publishing works

The agent never publishes on its own say. `publish` and `rollback` need the person's approval:

- **In a client with a confirmation dialog** (MCP elicitation), the server asks the person there,
  with a summary of what goes live.
- **Otherwise** the tool answers `approvalRequired` with an `approvalUrl` and a `summary`. The
  agent gives both to the person, who opens the link on app.lumitra.co. Approving there needs the
  editor sign-in of someone allowed to publish that site, from the last 15 minutes (an older
  sign-in is asked to sign in again), and only the page's button records the decision. The agent
  then calls the tool again with the `approvalId`.
- An approval is for exactly one site at one version (and, for a rollback, one revision). Any
  edit after it, or five minutes passing, makes it invalid, and the agent has to ask again.
- `merge_branch` needs the person's approval the same way, from someone allowed to merge into that
  site, and is for exactly one branch and one site at the versions shown. A merge changes the
  site's draft and publishes nothing; a branch itself can never be published.
- Catalogue changes need the person's approval the same way on a shop that takes real orders (live
  Stripe payments switched on, or a paid order on that site): `create_product` or `update_product`
  that publishes a product, `update_variant` that changes a published product's price, and
  `set_product_options` on a published product. The approval is for exactly that change at the
  prices shown; a price changed after it makes it invalid. While a
  shop is pre-launch, and for drafts, texts, archiving and stock, no approval is asked.
- Nothing the agent reads (page text, tool answers) can approve anything. The skills tell the agent
  never to open an approval link itself.

A publish can be undone: `rollback` serves an earlier published version again.

## Limits

- Writes: 60 a minute per key, one at a time; a batch holds at most 200 operations and is all or
  nothing. Reads: 300 a minute. Stock photo searches: 30 per ten minutes. Approval links: 10 per
  ten minutes. Generations: one at a time per key. Section announcements: 20 a minute, at most 20
  sections each and 3 announced plans per site; a plan ends three minutes after the agent's last
  call.
- Every write names the version it was based on. If anyone changed the site since, it is refused
  with `site_changed` and nothing is written; the agent reads again and redoes the change.
- Deleting sites or domains is not possible through the server. Pages can be deleted (`deletePage`),
  never the home page or the last page.
- The preview link needs an editor sign-in at app.lumitra.co; an agent without a signed-in browser
  hands the link to you.

## Troubleshooting

| Answer | Meaning |
|---|---|
| 401 `a valid company API key is required` | No key, a wrong key, or the variable was not expanded (see above). |
| 403 `sites_not_enabled` | The key lacks the `sites` grant, or Lumitra Sites is not enabled for the company. |
| 403 `no_sites_workspace` | The company has no sites workspace the key can act in (a member key, or a brand-new company; retry shortly). |
| 429 / `rate_limited` | Too many calls; wait the seconds the answer names. |
| 503 `auth_unavailable` | The sign-in service is briefly unavailable; retry shortly. |

## Where this comes from

This repository is the published mirror of the plugin. It is generated from `plugin/lumitra-sites`
and `plugin/lumitra-sites-mirror` in the Lumitra Sites source repository
([marlinjai/framer-clone](https://github.com/marlinjai/framer-clone)) and checked against them on
every sync, so the two cannot drift. Changes go to the source repository. Lumitra Sites
itself (the server these tools call) is a hosted service at
[app.lumitra.co](https://app.lumitra.co); nothing in this repository runs it.

## Links

- Lumitra Sites: https://app.lumitra.co
- Agent Plugins spec: https://agent-plugins.org/specification
- Agent Skills spec: https://agentskills.io/specification
- Model Context Protocol: https://modelcontextprotocol.io
