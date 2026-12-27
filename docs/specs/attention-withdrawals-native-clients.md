---
title: Attention withdrawals in native clients
summary: "Contract for a native app that removes notifications viewed on another device: when to call attention.withdrawals.since, how to match delivered notifications, and where to keep the cursor."
read_when:
  - Building notification clearing in a native iOS or Android app
  - Changing attention.withdrawals.since or the alert notice fields it relies on
---

# Attention withdrawals in native clients

When you open a conversation on one device, the Gateway withdraws its notifications from your other devices (see [Choose where notifications go](/web/notifications#choose-where-notifications-go)). A phone app gets a sealed `clear` notice for that, but iOS may drop a background push, so a cleared notification can stay on the lock screen. This page is the contract a native app follows to catch up.

## The method

`attention.withdrawals.since` is a read-only Gateway method that needs `operator.read`.

- Parameters: `{ cursor?: string }`. Omitted or empty reads from the start of what the Gateway retains, seven days.
- Result: `{ withdrawals: Array<{ thread: string, tags: string[], at: number }>, cursor: string, complete: boolean }`.
- Scope: only the calling person (the connection's signed-in profile, or the Gateway's single operator when it has no profiles) and only the calling device (the connection's paired device ID, the same ID the app registers for native push). A connection without a device ID gets an empty, complete page.
- Order: oldest first. At most 500 a call. `complete: false` means call again at once with the returned `cursor`.
- `thread` is the session key the alert's `thread` field named. `tags` are the alert `tag` values withdrawn in that thread on this device. `at` is the Gateway's time of the withdrawal, in milliseconds since the epoch.
- The cursor is opaque: store it and send it back, never parse or compare it. A cursor the Gateway never issued, for example after its state was reset, reads from the start again.

## When to call it

Call it with the stored cursor:

1. when the app comes to the foreground (`UIApplication.willEnterForegroundNotification` or `sceneWillEnterForeground`, and once after launch once the Gateway connection is up);
2. when the app's web view reports it became visible; and
3. when any push from the Gateway arrives, alert or `clear`, in the notification service extension or `didReceiveRemoteNotification`, if a Gateway connection is available there.

Calls are cheap and idempotent: removing a notification twice does nothing. Keep at most one call in flight per Gateway; if a trigger fires during one, call once more when it ends.

## How to remove what it names

Every alert notice now carries `at`, the Gateway's time it was sent, next to `thread` and `tag`. Keep `thread`, `tag` and `at` in the notification's `userInfo` when you show it, and set `threadIdentifier` to `thread`.

For each withdrawal, on iOS:

1. Read `UNUserNotificationCenter.current().getDeliveredNotifications`.
2. Select each delivered notification whose `userInfo["thread"]` equals `thread`, or whose `userInfo["tag"]` is in `tags`, and whose `userInfo["at"]` is not later than the withdrawal's `at`. A notification without `at`, shown before this change, counts as earlier. Compare Gateway times only, never the device's `UNNotification.date`, so clock skew cannot remove a newer alert.
3. Remove them with `removeDeliveredNotifications(withIdentifiers:)`.
4. After the whole page is applied, store the returned `cursor`, then call again if `complete` is `false`.

A newer alert in the same thread, sent after the withdrawal, is kept on purpose: the person has not seen it yet.

## Where to keep the cursor

Keep one cursor per Gateway origin (scheme, host and port of the Gateway URL the app connects to), in the app's own storage, for example `UserDefaults` in the app group the notification service extension shares. A different Gateway, or a different signed-in profile on the same Gateway, keeps its own cursor; when the signed-in profile changes, clear the stored cursor for that origin. Never send one Gateway's cursor to another.

## What stays as it is

The sealed `clear` notice for a thread is still sent to a shell whose registration accepts `clear`, and the app should keep handling it. The method is the catch-up for a clear that did not arrive.
