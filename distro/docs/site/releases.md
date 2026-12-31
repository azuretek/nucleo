---
summary: "How Núcleo releases are versioned and named, which channel to follow, and how the pinned OpenClaw release moves."
title: "Releases"
---

# Releases

Every Núcleo build runs one pinned OpenClaw release with our changes on top. The [release list](https://github.com/azuretek/nucleo/releases) names both.

## Versions

| Build       | Version                                                           |
| ----------- | ----------------------------------------------------------------- |
| A release   | `<version>`, such as `0.0.1`                                      |
| A dev build | `<version>-dev.<build>.<sha>`, such as `0.0.1-dev.158.0a8d50ab8b` |

`<build>` counts the commits since the pinned OpenClaw release, so it only rises, and `<sha>` is the commit it was built from. The image carries the same version and proves it at build time against the package, the build info and the CLI.

The gateway reports both versions: Núcleo's, and the OpenClaw release it runs. The Control UI and the Núcleo app show Núcleo's first.

## Channels

- **dev**: every build that passed the gate. Every release today is a dev build.
- **stable**: releases we judge good enough to stand behind.

A host pins a version or an image digest rather than `latest`, so a later rebuild cannot change what is running. With nucleoctl, a gateway follows the channel it was installed on; see [Update](/update#channels-and-versions).

## When a release happens

A release is a decision, not a schedule, and happens only when something that shipped changed.

## The pinned OpenClaw release

Núcleo pins an official OpenClaw release, never OpenClaw's development branch, and moves the pin when OpenClaw publishes a release. A move is one reviewed change: the new release is merged in, each change we carry is checked against it, and any change OpenClaw has since made itself is retired. See [What we change](/changes).
