# PI Timer — setup (about 15 minutes, once)

PI Timer runs in your phone's browser and installs to your home screen like an app.
It needs to live at its own web address so EVE's login can send you back to it.
GitHub Pages hosts it for free.

## 1. Put the app online (GitHub Pages)
1. Sign in at github.com (make a free account if you don't have one).
2. Create a new **public** repository named `pi-timer`.
3. Click **Add file → Upload files** and drag in every file from this folder
   (index.html, app.js, pi.js, sw.js, manifest.webmanifest, icon-192.png, icon-512.png). Commit.
4. Go to **Settings → Pages**. Under "Build and deployment", pick **Deploy from a branch**,
   branch **main**, folder **/ (root)**, and Save.
5. After a minute your app is at `https://YOUR-GITHUB-NAME.github.io/pi-timer/`

## 2. Register it with EVE
1. Go to https://developers.eveonline.com/applications and sign in with your EVE account.
2. Create a new application:
   - Connection type: **Authentication & API Access**
   - Scope: **esi-planets.manage_planets.v1** (only this one)
   - Callback URL: `https://YOUR-GITHUB-NAME.github.io/pi-timer/`
     (the app's Setup tab shows the exact URL to use, with a Copy button)
3. Copy the **Client ID**. You don't need the secret key — the app uses PKCE login, which doesn't use one.

## 3. On your phone
1. Open your app's address in Chrome (Android) or Safari (iPhone).
2. Install it: Chrome menu → **Add to Home screen / Install app**; Safari → Share → **Add to Home Screen**.
3. Open it from the home screen → **Setup** → paste the Client ID.
4. Tap **Add character** and log in. Repeat for each character.
   Tip: on EVE's login page, log out between characters on different accounts.
5. Tap **Turn on alerts**, then **Add stops to calendar** for alerts while the app is closed.

## What it shows
- **Extractors**: the exact expiry time EVE stores for each extractor program.
- **Factories (est.)**: when the first imported or extracted input runs dry, from what's in storage,
  the launchpad and factory buffers, and how fast your factories use it.
- ESI only updates a colony's storage when you open that colony in game, so each card shows how old its data is.
- Your login tokens are stored only on your phone, in this app's storage. Removing a character deletes them.
  You can also revoke access any time at https://community.eveonline.com/support/third-party-applications/
