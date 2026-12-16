# Grokkie Umbrel store

This is a community app store for Umbrel with one app: Grokkie WhatsApp, made for Bitcoin Ekasi.

To add it on an Umbrel: App Store, the three dots, Community App Stores, paste this address, then Add:

https://github.com/vryfokkenou/grokkie-umbrel-store

Then install Grokkie WhatsApp and open it to set it up. The setup page asks for the app password that Umbrel shows on the app's page.

## Finding the tokens on the setup page

Open Grokkie WhatsApp from the Umbrel dashboard and sign in with the app password. Scroll down to the card titled "Tokens for Grok Bot". It sits below the "Wake test" card and above "Drafts waiting for approval".

- "Show API token" shows the API token. Grok Bot sends it as "Authorization: Bearer <API token>" on every API call.
- "Show approve token" shows the approve token. It is sent as "X-Approve-Token" to approve or reject drafts, and to save the webhook secret through the API.
- "New API token" and "New approve token" replace a token. Grok Bot then needs the new one.

## Saving the webhook secret through the API (version 0.2.1)

POST /config/webhook-secret with the body {"secret": "..."} saves the Grok Bot webhook secret, the same way the setup page does. The call needs the API token as the bearer token and the approve token as X-Approve-Token, and it must come over Tailscale while "Only accept API calls that come over Tailscale" is on. It allows 10 calls per 10 minutes. The secret is never shown in the answer or written to the logs.

## Files

- bitcoin-ekasi-grokkie-whatsapp/ holds the Umbrel app files.
- image/ holds the source of the app's Docker image, built for linux/amd64 and linux/arm64 by the GitHub Actions workflow and published to ghcr.io/vryfokkenou/grokkie-whatsapp-umbrel.

The app holds no secrets in this repo or in the image. The webhook address and secret, the WhatsApp link, the tokens and all chat settings are kept only in the app's own data folder on the Umbrel.
