# Manual deployment

Deploy Perako from your workstation to the Ubuntu host that serves `onezeronine.dev`. Nginx serves `https://expenses.onezeronine.dev` and proxies to Perako on `127.0.0.1:3000`. SQLite lives at `/var/lib/perako/expenses.db` across releases.

## Prepare the host

- Confirm you have SSH and sudo access. Create an `A` record for `expenses` pointing to the server's public IPv4 address. Ports 80 and 443 need to be reachable for certificate validation and HTTPS. [Namecheap DNS instructions](https://www.namecheap.com/support/knowledgebase/article.aspx/319/2237/how-can-i-set-up-an-a-address-record-for-my-domain/)
- Have Node.js 24 or newer, npm, OpenSSL, and Certbot with its Nginx plugin available on the server. The service runs as a dedicated Linux user, so install Node at a path that user can access. [Node.js downloads](https://nodejs.org/en/download) · [Certbot's Nginx instructions](https://eff-certbot.readthedocs.io/en/stable/using.html#nginx)

## Upload and install a release

Run this from the repo on your workstation. Replace `your-ssh-user` with your server login. The last command opens a shell in the uploaded release directory.

```sh
(
  set -e
  set -o pipefail
  perako_ssh='your-ssh-user@onezeronine.dev'
  perako_release="$(date -u +%Y%m%dT%H%M%SZ)-$$"

  ssh "$perako_ssh" "mkdir -p 'perako-staging/$perako_release'"
  COPYFILE_DISABLE=1 tar -cf - server.mjs package.json package-lock.json deploy/nginx/expenses.onezeronine.dev.conf \
    | ssh "$perako_ssh" "tar -xf - -C 'perako-staging/$perako_release'"
  ssh -t "$perako_ssh" "cd 'perako-staging/$perako_release' && exec bash"
)
```

Check the server's Node and npm versions. Use the path printed by `command -v node` for `ExecStart` below.

```sh
node --version
npm --version
command -v node
```

Install in the uploaded directory, then make that release current.

```sh
perako_release="$(basename "$PWD")"
npm ci --omit=dev &&
  sudo install -d -m 0755 "/opt/perako/releases/$perako_release" &&
  sudo cp -a --no-preserve=ownership . "/opt/perako/releases/$perako_release/" &&
  sudo ln -sfnT "/opt/perako/releases/$perako_release" /opt/perako/current
```

## Start Perako with systemd

On the first deployment, create the service user and generate the bearer token. The command creates a root-readable environment file and preserves an existing file on reruns.

```sh
getent passwd perako >/dev/null || sudo useradd --system --user-group --no-create-home --shell /usr/sbin/nologin perako
sudo install -d -m 0700 /etc/perako
sudo sh -c '
  set -euC
  [ ! -e /etc/perako/perako.env ] || exit 0
  umask 077
  perako_token=$(openssl rand -hex 32)
  printf "%s\n" \
    "PERAKO_MCP_TOKEN=$perako_token" \
    "PERAKO_PUBLIC_HOST=expenses.onezeronine.dev" \
    "PERAKO_DB_PATH=/var/lib/perako/expenses.db" \
    "PERAKO_PORT=3000" > /etc/perako/perako.env
'
```

Save the following as `/etc/systemd/system/perako.service`. Replace `/usr/bin/node` if the server uses a different absolute path. `StateDirectory` creates the persistent SQLite directory with access for the service user. [systemd service execution settings](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#RuntimeDirectory=)

```ini
[Unit]
Description=Perako expense MCP server
After=network.target

[Service]
User=perako
Group=perako
WorkingDirectory=/opt/perako/current
EnvironmentFile=/etc/perako/perako.env
StateDirectory=perako
StateDirectoryMode=0700
UMask=0077
ExecStart=/usr/bin/node /opt/perako/current/server.mjs
Restart=on-failure
RestartSec=3s

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now perako
curl -fsS --retry 3 --retry-connrefused http://127.0.0.1:3000/healthz
```

## Enable HTTPS

Once the subdomain resolves to the server and the local health check passes, issue the certificate before enabling the [Nginx site](nginx/expenses.onezeronine.dev.conf). The site expects the certificate named `expenses.onezeronine.dev`. [Certbot certificate setup](https://eff-certbot.readthedocs.io/en/stable/using.html#nginx)

```sh
sudo certbot certonly --nginx --cert-name expenses.onezeronine.dev -d expenses.onezeronine.dev &&
  sudo install -m 0644 /opt/perako/current/deploy/nginx/expenses.onezeronine.dev.conf \
    /etc/nginx/sites-available/expenses.onezeronine.dev.conf &&
  sudo ln -sfnT /etc/nginx/sites-available/expenses.onezeronine.dev.conf \
    /etc/nginx/sites-enabled/expenses.onezeronine.dev.conf &&
  sudo nginx -t &&
  sudo systemctl reload nginx
```

## Verify the deployment

The health request should return `{"status":"ok"}`. The unauthenticated MCP request should print `401`.

```sh
curl -fsS https://expenses.onezeronine.dev/healthz
curl -sS -o /dev/null -w '%{http_code}\n' https://expenses.onezeronine.dev/mcp
```

Connect your MCP client to `https://expenses.onezeronine.dev/mcp` using `Authorization: Bearer <token>`, with the token from `/etc/perako/perako.env`. Record a transaction you want to keep, then call `export_transactions_csv` and open `transactions.csv` to check the entry.

If a check fails, view Perako's logs with `sudo journalctl -u perako -n 50 --no-pager`.

## Update or roll back manually

Before updating, record the current release path with `readlink /opt/perako/current`. Repeat the upload and install steps for the new release, then run `sudo systemctl restart perako` and repeat the verification checks. If the Nginx config changed, copy it into `sites-available` again and run `sudo nginx -t && sudo systemctl reload nginx`.

To roll back, replace the example path below with the previous release path you recorded. The service continues to use `/var/lib/perako/expenses.db`.

```sh
perako_previous='/opt/perako/releases/PREVIOUS_RELEASE'
test -f "$perako_previous/server.mjs" &&
  sudo ln -sfnT "$perako_previous" /opt/perako/current &&
  sudo systemctl restart perako
```

If the update also changed the Nginx site, reinstall the site config from the restored release, then test and reload Nginx.
