// Help text for `self-artifact help` and `self-artifact <command> --help`.

export const MAIN_HELP = `self-artifact — publish HTML pages to your own artifact server

Usage: self-artifact <command> [options]

Setup
  login [--server URL] [--token TOKEN]   save the server and token (token from stdin or a
                                         hidden prompt when --token is missing)
  logout                                 forget the saved token
  status                                 show the server, token source and whether auth works

Publish
  publish <file.html|dir> [options]      prints "Published v<n> · <visibility> · <url>";
                                         republishing the same path updates the same URL
    --title T --description D --icon I --label L
    --private | --link            visibility (default: private on create, unchanged on update)
    --file <published>=<source>   extra file for a single-file publish (repeatable)
    --entry <path>                entry file of a directory publish (default index.html)
    --id <id|url>                 update this artifact explicitly
    --new                         create a new artifact even if this path was published before
    --db                          enable the page database
    --base-version N              fail unless the latest version is N
    --json                        print the PublishResult as JSON

Manage
  list [-q TEXT] [--limit N] [--json]    artifacts, most recently updated first
  info <id|url> [--json]                 metadata, versions and files
  read <id|url> [--version N] [--path P] [--out DIR [--force]]
                                         print a file (default: the entry) to stdout,
                                         or download all files of the version into DIR
                                         (--force: replace files that already exist)
  export <id|url> [--version N] [--out FILE|-] [--force]
                                         save all files of the version as one zip,
                                         ./<slug>-v<N>.zip (--out -: to stdout;
                                         --force: replace an existing file)
  share <id|url> [--private] [--passcode CODE | --no-passcode]
                                         anyone with the link can view (--private: owner
                                         only); with a passcode, link viewers must enter it
                                         (--passcode - prompts for it or reads stdin, which
                                         keeps it out of shell history)
  edit <id|url> [--title T] [--description D] [--icon I] [--db | --no-db]
                [--passcode CODE | --no-passcode]
  cover <id|url> [--new | --scene TEXT | --auto | --off] [--wait] [--json]
                                         show the picture on the link-preview card, draw
                                         a new one, describe it yourself (--scene), go
                                         back to automatic or remove it (servers set up
                                         with COVER_IMAGE_URL; --wait: until it is drawn)
  delete <id|url> [--yes]                delete (asks for confirmation on a terminal)
  open <id|url>                          print the URL and open it in the browser

Page database
  db <id|url> collections
  db <id|url> list <collection> [--limit N] [--offset N] [--where JSON]
  db <id|url> get <collection> <docId>
  db <id|url> set|update <collection> <docId> <json | @file | ->
  db <id|url> add <collection> <json | @file | ->
  db <id|url> delete <collection> [docId]

Other
  mcp                                    MCP server on stdio (for Claude Code and other agents)
  serve                                  run the artifact server (configured by env variables)
  help [command] | --help | --version

<id|url> is an artifact id or any URL containing /a/<id>.

Examples
  self-artifact login --server https://artifacts.example.com
  self-artifact publish report.html
  self-artifact publish report.html --file style.css=./style.css --file img/logo.png=./logo.png
  self-artifact publish ./site --link --title "Launch plan"
  self-artifact share https://artifacts.example.com/a/k3m9x0q2w8e7r6t5y4u3i2o1
  self-artifact share k3m9x0q2w8e7r6t5y4u3i2o1 --passcode -
  self-artifact read k3m9x0q2w8e7r6t5y4u3i2o1 --out ./copy
  self-artifact db k3m9x0q2w8e7r6t5y4u3i2o1 add votes '{"choice":"blue"}'
  claude mcp add self-artifact -- self-artifact mcp

Config lives in $SELF_ARTIFACT_CONFIG_DIR, $XDG_CONFIG_HOME/self-artifact or
~/.config/self-artifact. SELF_ARTIFACT_URL and SELF_ARTIFACT_TOKEN override the saved login.
`;

export const COMMAND_HELP = {
  login: `Usage: self-artifact login [--server URL] [--token TOKEN]

Save the server URL and token after checking them with GET /api/artifacts?limit=1
(nothing is saved when the server rejects the token). Prints which server it checks
(and where that URL came from) and warns before sending the token over plain http://
to a host that is not local or on a private network.

  --server URL    server base URL, e.g. https://artifacts.example.com
                  (default: SELF_ARTIFACT_URL or the saved server)
  --token TOKEN   admin token; when missing it is read from stdin if stdin is not a
                  terminal, otherwise prompted for without echo. Prefer stdin or the
                  prompt: command-line arguments can end up in shell history.
                  Tokens are printable ASCII without spaces.

Examples
  self-artifact login --server https://artifacts.example.com
  printf '%s' "$TOKEN" | self-artifact login --server https://artifacts.example.com
`,
  logout: `Usage: self-artifact logout

Remove the saved token from config.json (the server URL and the republish memory are kept).
`,
  status: `Usage: self-artifact status

Show the config directory, the server, where the token comes from (never the token itself)
and whether the server accepts it. Exits with 1 when not logged in or auth fails.
`,
  publish: `Usage: self-artifact publish <file.html|dir> [options]

Publish a page and print "Published v<n> · <visibility> · <url>". Publishing the same path
again updates the same artifact (same URL, new version).

A single .html/.htm file is uploaded as index.html; updates merge, so supporting files from
earlier publishes are kept. A directory is uploaded as-is (dotfiles, dot-directories,
node_modules and symlinks are skipped) and each update replaces all files.
Pages must reference their files with relative paths (style.css, not /style.css).
Never published: anything inside a hidden directory or file (.ssh, .config, .env,
.git …), system directories (/etc, /proc, …) and the self-artifact config directory,
also when reached through a symlink.

  --title T                 title (default: the page's <title>, else the file name)
  --description D           short description
  --icon I                  one short generic word, e.g. chart
  --label L                 name of this version, e.g. "Draft"
  --private | --link        visibility (default: private on create, unchanged on update)
  --file <published>=<src>  extra file for a single-file publish (repeatable)
  --entry <path>            entry file of a directory publish (default index.html)
  --id <id|url>             update this artifact explicitly
  --new                     create a new artifact even if this path was published before
  --db                      enable the page database (window.artifact.db)
  --base-version N          fail with a conflict unless the latest version is N
  --json                    print the PublishResult as JSON

Examples
  self-artifact publish report.html
  self-artifact publish report.html --file style.css=./style.css --file data/q3.json=./q3.json
  self-artifact publish ./dist --entry app.html --link
`,
  list: `Usage: self-artifact list [-q TEXT] [--limit N] [--json]

List artifacts, most recently updated first.

  -q, --query TEXT   only artifacts whose title, description or id contains TEXT
  --limit N          at most N artifacts (server default 100, max 500)
  --json             print the API response as JSON
`,
  info: `Usage: self-artifact info <id|url> [--json]

Show an artifact's metadata, versions and the files of the latest version.
`,
  read: `Usage: self-artifact read <id|url> [--version N] [--path P] [--out DIR [--force]]

Without --out, print one file (default: the entry page) to stdout (control characters
are escaped when stdout is a terminal).
With --out, download all files of the version into DIR (or only --path). Every name is
checked before anything is written: names with a hidden ("."-prefixed) part or that
Windows can't store (":", trailing dot or space, CON/NUL/COM1 …, "~1" short names) are
refused, and DIR must not be a hidden, system or config directory.

  --version N   version to read (default: latest)
  --path P      published path of the file (default: the entry)
  --out DIR     directory to download into (created if needed)
  --force       replace files that already exist in DIR (default: refuse, write nothing)
`,
  export: `Usage: self-artifact export <id|url> [--version N] [--out FILE|-] [--force]

Download all files of a version as one zip archive and print "Saved <file> (<size>) · v<N>".
The file is named after the title and the version, e.g. "Đề xuất và kế hoạch Q4" v3 →
de-xuat-va-ke-hoach-q4-v3.zip, and the files inside sit under the folder de-xuat-va-ke-hoach-q4-v3/.
The archive goes to a temp file that is renamed only once it is complete, so a failed
download leaves nothing behind. It is never written into a hidden, system or config
directory.

  --version N   version to export (default: latest)
  --out FILE    save as FILE instead of ./<slug>-v<N>.zip (an existing directory, or a path
                ending in "/", gets the default name inside it)
  --out -       write the archive to stdout (refused when stdout is a terminal)
  --force       replace the file if it already exists (default: refuse)

Examples
  self-artifact export k3m9x0q2w8e7r6t5y4u3i2o1
  self-artifact export k3m9x0q2w8e7r6t5y4u3i2o1 --version 2 --out ~/Downloads/
`,
  share: `Usage: self-artifact share <id|url> [--private] [--passcode CODE | --no-passcode]

Make the artifact viewable by anyone with the link, or with --private make it owner-only
again (links shared earlier stop working).

  --private          owner-only again
  --passcode CODE    everyone but you must also enter CODE (6 to 128 characters) on the
                     page before they see it; on a private artifact it applies once it is
                     shared. The passcode can't be shown again: send it separately from
                     the link.
  --passcode -       read the passcode from stdin, or on a terminal prompt for it twice
                     without echo. Prefer this: command-line arguments can end up in
                     shell history.
  --no-passcode      remove the passcode
  --json             print the updated artifact as JSON

Examples
  self-artifact share k3m9x0q2w8e7r6t5y4u3i2o1 --passcode -
  printf '%s\\n' "$CODE" | self-artifact share k3m9x0q2w8e7r6t5y4u3i2o1 --passcode -
  self-artifact share k3m9x0q2w8e7r6t5y4u3i2o1 --no-passcode
`,
  edit: `Usage: self-artifact edit <id|url> [--title T] [--description D] [--icon I] [--db | --no-db]
                          [--passcode CODE | --no-passcode]

Change metadata without publishing a new version. An empty value (--title "") clears it.

  --title T, --description D, --icon I
  --db | --no-db     turn the page database on or off
  --passcode CODE    link viewers must enter CODE (6 to 128 characters) before they see the
                     artifact; you never need it. --passcode - reads it from stdin or prompts
                     twice without echo (preferred: command-line arguments can end up in
                     shell history). It can't be shown again.
  --no-passcode      remove the passcode (an empty --passcode "" is refused)
  --json             print the updated artifact as JSON
`,
  cover: `Usage: self-artifact cover <id|url> [--new | --scene TEXT | --auto | --off] [--wait] [--json]

Show or change the picture on an artifact's link-preview card (the image that chat apps and
social sites show next to a shared link). Servers set up with COVER_IMAGE_URL draw one for
every artifact with their own image model: of your description when you gave one, else of a
scene made up from the title and content. Drawing one takes from seconds to a minute or so,
depending on the server, and longer when other pictures are waiting (one at a time).

Without an option, print what the picture shows and the card's URL. Only one of --new,
--scene, --auto and --off at a time.

  --new          draw a new picture now
  --scene TEXT   draw a picture of TEXT, a short English description (at most 300
                 characters), e.g. "a phin filter dripping coffee into a glass"; later
                 pictures keep using it
  --auto         go back to a scene the server makes up, and draw a new picture
  --off          remove the picture and stop drawing one (--new, --scene or --auto bring
                 it back)
  --wait         wait until the picture is drawn (checks every 2 seconds); exits with 1
                 when it can't be drawn or isn't done after 5 minutes
  --json         print the server's cover status as JSON

Examples
  self-artifact cover k3m9x0q2w8e7r6t5y4u3i2o1
  self-artifact cover k3m9x0q2w8e7r6t5y4u3i2o1 --scene "a phin filter dripping coffee" --wait
  self-artifact cover k3m9x0q2w8e7r6t5y4u3i2o1 --off
`,
  delete: `Usage: self-artifact delete <id|url> [--yes]

Delete an artifact with all versions and data. Asks for confirmation on a terminal;
without a terminal, --yes is required.
`,
  open: `Usage: self-artifact open <id|url>

Print the artifact's URL and try to open it in the default browser.
`,
  db: `Usage:
  self-artifact db <id|url> collections
  self-artifact db <id|url> list <collection> [--limit N] [--offset N] [--where JSON]
  self-artifact db <id|url> get <collection> <docId>
  self-artifact db <id|url> set|update <collection> <docId> <json | @file | ->
  self-artifact db <id|url> add <collection> <json | @file | ->
  self-artifact db <id|url> delete <collection> [docId]

Read and write the page database (what the page sees as window.artifact.db). Works as the
owner even when the page's db capability is off. Data is inline JSON, @path to read a
file, or - to read stdin. "set" replaces a doc, "update" shallow-merges fields into it,
"delete" without a docId drops the whole collection. --where matches top-level fields
exactly, e.g. --where '{"done":false}'.
`,
  mcp: `Usage: self-artifact mcp

Run the MCP server on stdio (newline-delimited JSON-RPC). It uses the same login and
republish memory as the CLI. Register it with:
  claude mcp add self-artifact -- self-artifact mcp
`,
  serve: `Usage: self-artifact serve

Run the artifact server. Configuration comes from environment variables:
  ADMIN_TOKEN (required, >= 24 chars), ADMIN_PASSWORD, SESSION_SECRET, PORT (8080),
  HOST (127.0.0.1), DATA_DIR (./data), PUBLIC_URL, CONTENT_URL, TRUST_PROXY,
  MAX_FILE_MB (25), MAX_PUBLISH_MB (64), MAX_FILES (500), CONTENT_TOKEN_TTL_HOURS (24),
  DB_MAX_KB (2048)
`,
};
