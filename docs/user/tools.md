# MCP servers and skills

Work Hub can add MCP servers to the agent sessions on an environment and hide skills from its
agents. Open **Asset center** from the sidebar or **Settings → Tools** to add, edit and remove
servers. You can also ask an agent to add one: it asks you
for any key in a private card. Either way, a value marked **Secret** goes to Work Hub's secret store,
never into settings.json. You can also edit the environment's `<t3-home>/userdata/settings.json`
(`~/.work-hub/userdata/settings.json` by default) yourself. Work Hub reads the file as soon as it's saved.
Agent sessions get the change when they next start.

**Add asset → Discover MCP servers** lists the servers Claude, Codex, Grok Build, Kiro,
Antigravity and fx load from their own config files on that environment. Importing copies one
into Work Hub's list, so every agent gets it. `${NAME}` references come along; keys and other values
written into the agent's config don't, so the form asks for them again. Work Hub never changes those
files. A server that signs in with OAuth needs signing in again in Work Hub.
To use a configuration snippet instead, choose **Import MCP JSON**, paste an `mcpServers`
object without secrets, choose a server and review its settings before saving.

If the file isn't valid JSON or holds a value Work Hub can't read, Work Hub runs on default settings
until the file is fixed. The server log says what it couldn't read.

## MCP servers

Servers go under `mcpServers`, keyed by name. A name starts with a lowercase letter and uses only
lowercase letters, digits, `-` and `_`, up to 48 characters. Otherwise the JSON from a server's docs
works as written. Never put a key or token in this file. Name an environment variable instead, as
`${NAME}`, `${NAME:-default}` or `${env:NAME}`:

```json
{
  "mcpServers": {
    "playwright": { "command": "npx", "args": ["@playwright/mcp@latest"] },
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": { "Authorization": "Bearer ${GITHUB_TOKEN}" }
    }
  }
}
```

Work Hub fills in variables when an agent session starts, from the environment Work Hub runs in. On
macOS and Linux it also reads them from your login shell, so an `export` in your shell profile works
for the desktop app too. A server that names a variable that isn't set is left out of the session,
and the server log says which variable.

A key an agent saved shows in the file as an empty value with `"valueRedacted": true`. Leave that
line as it is to keep the key. Keys are stored under the server's name, so after renaming a server,
ask an agent to set its keys again. Work Hub reads a value you write as written: a key typed into the
file reaches the server as written. Header values and OAuth client secrets show hidden in the app,
and the next settings save moves them to the secret store.

Most servers that sign in with OAuth need nothing more: the first agent session that uses one shows
a notice with a **Sign in** button. Some, such as Google's, only accept a client you registered with
them yourself. In **Asset center**, edit the server and fill in **OAuth client**, or give that
client's ID and secret under `oauth` in the file, the secret as a `${NAME}` variable or saved by an
agent like any other key:

```json
{
  "mcpServers": {
    "gmail": {
      "url": "https://gmailmcp.googleapis.com/mcp/v1",
      "oauth": {
        "clientId": "1234-abc.apps.googleusercontent.com",
        "clientSecret": "${GMAIL_CLIENT_SECRET}"
      }
    }
  }
}
```

With **Settings → Labs → MCP gateway** on, Work Hub signs in to such servers itself, and every agent
that gets your servers reaches them through Work Hub, which keeps the sign-in out of the agent's
config. With it off, only Claude and Codex use `oauth`; other agents connect without it.

Set `"enabled": false` on a server to switch it off without removing it. The names `t3-code` and
`t3-code-direct` are taken by Work Hub's own servers.

These servers come on top of the ones each agent loads from its own config, which Work Hub never
edits. Claude, Codex, Grok Build, OpenCode and the ACP agents (such as Kiro and Antigravity) get
them. An ACP agent that doesn't support URL servers gets only the command ones, plus the servers
Work Hub signed in to through the MCP gateway. OpenCode 1.x gets
them only when Work Hub starts the OpenCode server, not on one set by URL. Muse Code and Pi aren't
supported yet.

## Skills

`"disabledSkills": ["grill-me"]` hides those skills from agents on the environment. Use each skill's
exact name. Only Claude, Codex and OpenCode apply it; other agents have no way to hide one skill, so they
can still use it.

### Install and update a Skill

In **Asset center**, select the directly connected environment where your agent runs. Choose
**Add asset → Import a Skill**. Use an absolute directory or ZIP path **on that machine**, a
public GitHub repository URL, or a bundle exported from another environment. A directory must
contain `SKILL.md` with a name and description. For a repository with multiple Skills, specify
the subdirectory containing the one you want.

Check the installation path, files and instructions before confirming. Installation does not
run scripts or install dependencies. Agents may run the scripts later. Only install packages
you trust. A package remains on its installed version until you update it. To replace it,
preview a new package with the same name. You can roll back to the previous version.
Uninstalling removes the managed copy from the installation directory, not your original source.

**Installed** and **enabled for a project** are different from being available to an agent.
If no provider detects the Skill, check the installation path and the folders your agent scans.
Use the agent's usual `$` or `/` menu to reference a Skill it detects.

### Copy an asset from another environment

Connect directly to both environments, select the **destination** in **Asset center**, then
choose **Add asset → Import from another environment**. Select the source. This makes a
one-time copy, not a live link. A cluster-only connection cannot transfer assets.

- **Skill:** Check the version and files before choosing **Send for preview**. This sends the
  whole package to the destination, including any secrets you put in its files. Review it there
  before confirming installation. To update the copy later, repeat the import.
- **MCP:** Choose a server template. It includes the server name, transport type, and names of
  headers or environment variables. Enter the address or command, arguments and credentials on
  the destination before saving. The source's sign-in and OAuth settings aren't copied.

The former **Shared resources** feature is retired. Upgrading removes its stored text versions,
lists, assignments, permissions and cached copies. Save any text you need **before upgrading**.
Existing conversations and native Skill files are not removed.

## Per project

In **Asset center → Groups**, collect Skills and MCP servers you use together. In **Project**,
choose a project, then **Manage bindings** to apply one or more groups. Check the list of tools
to enable before applying. Existing overrides are preserved. Editing or unbinding a group
doesn't undo settings you already applied. Use the individual switches or **Restore inherited
setting** to follow the environment again. A project switch does not sign in to an MCP server.

Ask an agent to add a server for one project only, or to switch one off there. Select the project
in **Settings → Tools** to see the servers it adds, sign in to or out of one, or remove it. In the
file, `projectSettingsOverrides`, keyed by project id, changes these for one project:

```json
{
  "projectSettingsOverrides": {
    "<project id>": {
      "mcpServers": {
        "linear": { "enabled": false },
        "tracker": { "command": "tracker-mcp" }
      },
      "disabledSkills": { "grill-me": false, "prepare-pr": true }
    }
  }
}
```

A server with a command or URL is added to the project, replacing an environment server of the same
name. One with only `"enabled"` switches an environment server off or on for the project. Under
`disabledSkills`, `true` hides a skill in the project and `false` brings back one the environment
hides.
