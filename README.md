# Grokkie Umbrel store

This is a community app store for Umbrel with one app: Grokkie WhatsApp, made for Bitcoin Ekasi.

To add it on an Umbrel: App Store, the three dots, Community App Stores, paste this address, then Add:

https://github.com/vryfokkenou/grokkie-umbrel-store

Then install Grokkie WhatsApp and open it to set it up. The setup page asks for the app password that Umbrel shows on the app's page.

- bitcoin-ekasi-grokkie-whatsapp/ holds the Umbrel app files.
- image/ holds the source of the app's Docker image, built for linux/amd64 and linux/arm64 by the GitHub Actions workflow and published to ghcr.io/vryfokkenou/grokkie-whatsapp-umbrel.

The app holds no secrets in this repo or in the image. The webhook address and secret, the WhatsApp link, the tokens and all chat settings are entered on the setup page and kept only in the app's own data folder on the Umbrel.
