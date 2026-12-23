# Tempo & Key

A minimal web tool that shows the **BPM, musical key and Camelot code** of every song in your Spotify playlists. Static site (HTML, CSS, JS), so it hosts free on GitHub Pages. No backend, no secrets.

## How it works

- **Playlists** come from the Spotify Web API, via the PKCE login flow (safe for a public static site).
- **BPM and key** come from [ReccoBeats](https://reccobeats.com), a free keyless API that looks tracks up by Spotify ID. Spotify closed its own audio-features endpoint to new apps in November 2024, so it can't be used here.
- Results are cached in your browser, so reopening a playlist is instant.

## Deploy on GitHub Pages

1. Create a new public repo and upload all the files in this folder (`index.html`, `styles.css`, `app.js`, `config.js`, `README.md`).
2. Repo **Settings → Pages → Deploy from a branch → `main` / root**. Your site will be at `https://<you>.github.io/<repo>/`.
3. Go to the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard) and create an app (tick **Web API**).
4. In the app's settings add this **Redirect URI**, exactly, including the trailing slash:
   `https://<you>.github.io/<repo>/`
5. Under **User Management**, add the email of every Spotify account that will use the site.
6. Copy the app's **Client ID** into `config.js` and commit. (Or leave it empty and the site asks for it on first use.)

Spotify limits new "personal" apps (previously "Development Mode") to a few allow-listed users and requires the app owner to have Premium. Check your dashboard for the current limits.

## Test locally

```
python3 -m http.server 8000
```
Open `http://127.0.0.1:8000/` (use 127.0.0.1, not localhost) and add `http://127.0.0.1:8000/` as a second Redirect URI. **Try a demo** works without any setup.

## Good to know

- Tempo and key are model estimates and can differ from other tools. Half-time and double-time (70 vs 140 BPM) mix-ups happen.
- Songs missing from ReccoBeats show "—". Newer and niche releases are the usual gaps.
- Click a Camelot chip to filter to harmonically compatible tracks (same, ±1, and relative major/minor).
- Local files and podcast episodes are skipped.
