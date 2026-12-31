---
summary: "Connect the Núcleo app to a Núcleo gateway, trust its certificate, and approve the device."
title: "Connect and pair"
---

# Connect and pair

## 1. Add your gateway

The setup window opens on first launch.

1. Pick a suggested gateway, or **Add** your own. **Test connection** checks it is reachable.
2. Press **Edit** on it and save its token. On the gateway host, `nucleoctl token` prints it.
3. Press **Connect**. When the Control UI is ready, a green strip says so, with **Open it**. If it fails, the row says why.

## Which address to use

Use an address with a real certificate, such as your tailnet name (`https://<host>.<tailnet>.ts.net`) or a reverse proxy, with no port. See [Install](/install#reach-it-from-elsewhere).

An address on the gateway's own port, `:18789`, is self-signed, so the app **refuses** the first connection and raises a notice with a link to Settings, where the certificate is waiting. Trusting it pins that exact certificate for that host alone. If the host later presents a different one, the app says so and shows both, and the old pin stays until you choose otherwise. There is no yes-or-no prompt, on purpose: the safe outcome is the one you get by doing nothing.

## 2. Approve the device

The first time a new device connects, the gateway can ask for it to be approved. Approve it from the Control UI's **Devices** page on a device that is already signed in. How device pairing works on the gateway is described in [OpenClaw's documentation](<https://docs.openclaw.ai/web/control-ui/connect-and-pair#device-pairing-(first-connection)>).

## Several gateways

The app keeps a list. Switch between gateways in Settings, or from the tray on the desktop.
