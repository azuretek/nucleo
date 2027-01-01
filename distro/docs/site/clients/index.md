---
summary: "The Núcleo app is the client for the Núcleo gateway: the way you talk to it, on desktop, iPhone, Android and the web."
title: "The Núcleo app"
---

# The Núcleo app

If the Núcleo gateway is the nucleus of the system, the Núcleo app is how you talk to it. It is the Control UI as an app of its own, on every device you use, with the gateway's token kept for you so you never paste one in.

| Platform              | Status                                                           |
| --------------------- | ---------------------------------------------------------------- |
| macOS, Windows, Linux | Ships today. [Install](/clients/install#desktop)                 |
| iPhone                | Delivered through TestFlight. [Install](/clients/install#iphone) |
| Android               | In development.                                                  |
| Web                   | The Control UI in any browser, served by your gateway.           |

Every platform shows the same pages from one shared core, so a feature lands everywhere at once, and the app names itself first on the version surfaces, then the gateway it is connected to.

## What it does

- Keeps a list of gateways and their tokens, encrypted on the device, and supplies the token on every connect.
- Trusts a self-signed gateway only on your explicit choice, pinned to that exact certificate for that host.
- On the desktop: a window of its own, a tray icon, close to tray, open at login and a global shortcut (`Cmd/Ctrl+Shift+O`).
- Updates itself on the desktop; on iPhone, TestFlight does.

The Núcleo app is a client only. It does not run a gateway or make the device a node.

## An app older than the gateway supports

Every gateway names, for each app, the oldest app version it supports, what it offers that app, and where a newer build is installed from. The app reads those from the gateway it is connected to, so a gateway that needs a newer app can tell it so and send you to [the app's releases](https://github.com/azuretek/nucleo-client/releases), and moving those links never needs a new app first. Builds from before the app was renamed from Chela are matched too.

## Next

- [Install the app](/clients/install)
- [Connect and pair](/clients/pairing)
