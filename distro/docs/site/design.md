---
summary: "Why Núcleo is a pinned distribution of OpenClaw, what it is built for, and the principles behind it."
title: "Why Núcleo"
---

# Why Núcleo

_Núcleo_ is Spanish for nucleus: the centre the rest of the system turns around. The Núcleo app is how you talk to it.

We run an agent platform that a household relies on across every device, and it has to keep working between upgrades. We also need to ship a fix without waiting, say exactly what is running, and reproduce it. A fork alone gives the second only until someone force-pushes, and a published image gives neither. So Núcleo pins an OpenClaw release, carries our work as a small set of changes on top, and builds the artifact itself.

## What it is built for

- **Steady.** A release is pinned and moved one release at a time, and every change is tested before it ships.
- **Lean and quick.** Faster startup and less memory and CPU at rest than stock OpenClaw, on hardware down to an old laptop, a spare mini PC or a Raspberry Pi.
- **One client on every device.** The Núcleo app on desktop, iPhone, Android and the web, all built on the Control UI, so a feature lands everywhere at once.
- **A good place to work with an agent**, writing, running and reviewing code being a primary use.
- **Fixes without waiting**, while every fix OpenClaw could use is still sent to OpenClaw.

## Principles

- **Stability over the newest thing.** We pin an official release, never OpenClaw's moving development branch, so a broken day upstream is not a broken day here.
- **Small hardware is a target.** A change that grows memory, disk or startup time has to justify it.
- **Performance is measured, not assumed.** A performance change carries the measurement behind it.
- **Stay mergeable.** Only what you see from outside is renamed Núcleo. The code, the configuration keys and the documentation stay OpenClaw's, so every OpenClaw release still merges, and OpenClaw's documentation still applies.
- **Test what we change**, and never weaken OpenClaw's own tests to get a pass.
