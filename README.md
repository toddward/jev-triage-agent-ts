# Email triage

Checks one Gmail account every 5 minutes, classifies each new message, and shows the results on a page.

TypeScript on Node 24, which runs the `.ts` files directly: there is no build step.

## Run

From this folder. You run the secret commands yourself, so the keys never pass through an agent.

```bash
podman build -t email-triage .
podman volume create email-triage-data
printf %s "$TYPESAFE_API_KEY" | podman secret create typesafe_api_key -
printf %s "$CLIENT_ID"        | podman secret create google_client_id_personal -
printf %s "$CLIENT_SECRET"    | podman secret create google_client_secret_personal -
podman run -d --name email-triage --restart=on-failure \
  -p 127.0.0.1:8000:8000 \
  -v email-triage-data:/data \
  -v ./tuning:/app/tuning:ro,Z \
  --secret typesafe_api_key,type=env,target=TYPESAFE_API_KEY \
  --secret google_client_id_personal,type=env,target=GOOGLE_CLIENT_ID_PERSONAL \
  --secret google_client_secret_personal,type=env,target=GOOGLE_CLIENT_SECRET_PERSONAL \
  email-triage
# after a reboot:  podman start email-triage
# from the Mac:    ssh -L 8000:127.0.0.1:8000 <linux box>   then open http://localhost:8000
# tuning: edit tuning/questions.toml with any editor; the next check uses it
# logs:            podman logs email-triage   (one line per check)
```

The local port on the Mac must be 8000: it's in the sign-in redirect URI (`http://localhost:8000/oauth/callback`).

Google refresh tokens might expire. If the page shows "needs sign-in", click Connect again.

## Dashboard

`/dashboard` is a shared board of what Jev promotes: newly classified mail with a `proceed` verdict, and `review` ones
marked "Jev isn't sure". Cards leave it when someone marks them done or dismissed. For the "View as" names, set
`[dashboard] people` in `config.toml` (then rebuild the image). They only record who cleared a card: the page has no login.

To try it with made-up events, separate from the real app and its data:

```bash
npm ci
npm run demo                    # http://localhost:8001/dashboard, on this machine only
HOST=192.168.1.20 npm run demo  # this machine's network address: anyone on the network can open it
rm -r demo/data                 # with the demo stopped: start over
```

A new source supplies a `SourceItem` (`src/events.ts`): its name, its own ID for the item, a title, who it's from, when,
and an optional `https://` link. `toEvent` adds Jev's answers, or returns null if Jev wouldn't promote it, and
`db.saveEvent` checks and saves it. A repeat of the same source and ID is ignored.

## Moving from the Python version

It reads the same `email-triage-data` volume (database and Google sign-ins) and uses the same secrets and `podman run` command:

```bash
podman build -t email-triage .
podman rm -f email-triage     # the volume and secrets stay
podman run ...                # as above
```

## Develop

```bash
npm ci
npm test    # typecheck, then the tests
```

`HANDOFF.md` and `docs/superpowers/` are the design history from the Python version.
