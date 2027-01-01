# Deployment

<https://nouscope.org> is a static build served by an assets-only Cloudflare Worker named `nouscope`. There is no server code, and no Cloudflare Access because the site is public.

## Deploy

Merge or push to `main`. GitHub Actions ([`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml)) then builds the site and publishes `dist/` to Cloudflare. Pull requests get a build and a dry run only.

Check the result in the repo's **Actions** tab, then at <https://nouscope.org>.

To roll back, `git revert` the commit and push to `main`.

- [`cloudflare.config.ts`](../cloudflare.config.ts) sets the account, Worker name and domain. Each deploy replaces the whole site with the contents of `dist/`.
- Caching is Cloudflare's default: browsers revalidate every file on each visit, so a deploy shows up on the next page load. Don't add a long-lived `/assets/*` rule in a `_headers` file: it also applies to 404 responses.
- `public/audio/demo.mp3` is gitignored, so the published site doesn't include a demo track.

## One-time setup

The workflow needs a repository secret named `CLOUDFLARE_API_TOKEN`:

1. In the Cloudflare account that owns nouscope.org, create an API token from the **Edit Cloudflare Workers** template, limited to that account and the `nouscope.org` zone.
2. Add it to this repo, pasting the token when prompted:

   ```bash
   gh secret set CLOUDFLARE_API_TOKEN --repo soundtrip-health/nouscope
   ```

If the token expires or is revoked, deploys fail but the site stays up.

## Manual deploy (backup)

Use this if GitHub Actions is unavailable. It publishes whatever is in your working copy, so start from an up-to-date, clean `main`:

```bash
git switch main && git pull && git status   # should be clean
npm ci && npm run build
npx cf auth whoami || npx cf auth login
npx cf deploy ./dist --dry-run && npx cf deploy ./dist
```

`npm ci` fetches muse-js from GitHub over SSH. Without a GitHub SSH key, first run `git config --global url."https://github.com/".insteadOf "ssh://git@github.com/"`, as the workflow does.

## Dev

On solaris, `~/git/it/bin/dev nouscope` runs Vite with hot reload from `compose.dev.yml`. It mounts the live checkout, with `.git` read-only, and is published on the tailnet IP only, at `http://100.121.203.40:5173`. Stop it with `bin/dev nouscope down`.

Web Bluetooth and the microphone need a secure context. For headset work, open `http://localhost:5173` through `ssh -L 5173:100.121.203.40:5173 solaris`.

Never expose the Vite dev server publicly: it serves the source tree and the dev tooling.

## Previous hosting

Until the move to Cloudflare, the site ran on solaris as a container behind the Cloudflare tunnel. `Dockerfile` and `compose.prod.yml` are left over from that and can be removed once the move is confirmed.
