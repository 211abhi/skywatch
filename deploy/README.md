# Pipeline and server

```
push to main -> tests (server, web, end to end) -> images to GHCR -> ssh server COMMIT -> deploy.sh
```

The files in this folder are **reference copies**. The server's own files are changed by hand; the pipeline never uploads them. Its SSH key can run `deploy.sh` with a commit id and nothing else.

`deploy.sh` fetches the images, starts them, waits until they are healthy, and goes back to the previous version if they are not.

## 1. GitHub

```sh
gh auth refresh -h github.com -s workflow      # lets gh push workflow files
git init -b main && git add . && git commit -m "Skywatch"
gh repo create 211abhi/skywatch --private --source . --push
```

The tests and image builds run from here on. Deploying stays off until step 3.

## 2. Server, once

Claim ports 3500 (web) and 3501 (api) and `skywatch.orbya4.tech` in `SERVER-SETUP.txt`.

On your computer:

```sh
ssh-keygen -t ed25519 -N "" -C skywatch-github-actions -f skywatch_deploy
scp deploy/docker-compose.prod.yml deploy/deploy.sh deploy/env.prod.example deploy/nginx.conf root@SERVER:/tmp/
```

On the server:

```sh
mkdir -p /opt/skywatch && cd /opt/skywatch
mv /tmp/docker-compose.prod.yml /tmp/deploy.sh . && mv /tmp/env.prod.example .env.prod
chown root:root .env.prod deploy.sh && chmod 600 .env.prod && chmod 700 deploy.sh
nano .env.prod                                 # secrets (openssl rand -hex 24) and the Groq key

# One line. "restrict,command=" is what limits the key.
echo 'restrict,command="/opt/skywatch/deploy.sh" PASTE_CONTENTS_OF_skywatch_deploy.pub' >> /root/.ssh/authorized_keys

mv /tmp/nginx.conf /etc/nginx/sites-available/skywatch.conf
ln -s /etc/nginx/sites-available/skywatch.conf /etc/nginx/sites-enabled/
nginx -t && nginx -s reload
```

In Cloudflare, add the DNS record `skywatch` to the server's address, **Proxied**.

## 3. Turn deploying on

In the repository's settings, under *Secrets and variables > Actions*:

| | Name | Value |
|---|---|---|
| Secret | `VPS_HOST` | the server's address |
| Secret | `VPS_USER` | `root` |
| Secret | `VPS_SSH_KEY` | contents of `skywatch_deploy`; delete the file afterwards |
| Secret | `VPS_KNOWN_HOSTS` | output of `ssh-keyscan -t ed25519 SERVER`. Compare it with `/etc/ssh/ssh_host_ed25519_key.pub` on the server |
| Variable | `APP_URL` | `https://skywatch.orbya4.tech` |
| Variable | `DEPLOY_ENABLED` | `true` |

Under *Environments*, create `production` and add yourself as required reviewer. GitHub offers that on private repositories only with some paid plans; without it, every push to main that passes the tests is deployed.

Then run the pipeline from the Actions tab.

## Going back

```sh
/opt/skywatch/deploy.sh PREVIOUS_COMMIT_ID     # on the server; the last two versions are kept there
```

## Know before you start

- **Access.** With `APP_PASSWORD` empty, everyone on the internet can use the site, including its settings and delete buttons. Set it and run `deploy.sh` again to ask for a password.
- **Groq.** The free plan allows about 100 requests a day per model. Every automatic summary is one, and a question takes several. Under *Settings > Summaries and chat*, choose summaries for events with alerts, or only on request.
- **Disk.** One live source can write roughly 40 GB a day, and the 200 GB disk is shared with the other sites. Set limits under *Settings > Storage and deletion* before connecting one. As a last resort, storage stops accepting pictures when 40 GB are left (`-volume.minFreeSpace`).
- **CPU.** Detection takes about 0.1 to 0.2 seconds of CPU per frame at 5 frames per second (changeable in Settings), so expect up to one core per live source. The api container is capped at 2 of the 4.
- **Uploads** go in 8 MB parts, so Cloudflare's 100 MB limit per request does not apply. `MAX_UPLOAD_MB` sets the largest video.
- **Cameras** in your own network cannot be reached from the server. For those, add a source with *Send a live stream from my network* and run the command it shows next to the camera.
- **Backups.** Nothing backs up the `skywatch_db` and `skywatch_storage` volumes.
