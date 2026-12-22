# Adopting a new upstream release

A re-pin is a pull request that merges the new upstream release tag into `main`, like every other change to the fork.

1. **Open the re-pin.** Run `node scripts/pin-and-build.mjs --repin <tag> --apply` from `distro/` on the assembly host. It cuts `nucleo/repin-<tag>` from `main`, merges the tag into it, moves `pinnedTag` and `pinnedCommit` in `nucleo.json`, runs `nucleo verify`, pushes the branch with Actions switched off, and opens its pull request into `main`.
2. **Resolve a conflict, if the merge stops on one.** `nucleo repin` leaves the merge in progress on the re-pin branch and names every conflicting file in its log. Resolve each one upstream-first: where upstream already solves what one of our patches fixes, take upstream's code and retire that patch (remove its file from `distro/patches/` and add it to `retired` in `nucleo.json` with the pin it left on and why); otherwise keep our fix and integrate it. Then commit, set `pinnedTag` and `pinnedCommit` in `nucleo.json`, run `nucleo verify`, push the branch and open the pull request. Read the conflict list: it is the record of what this release means for what we carry.
3. **Let the gate decide.** The pull request runs `lint` and `tests`, and every carried patch's own tests show whether it still works on the new release. A patch that no longer passes is fixed in this pull request or retired in it.
4. **Merge it.** Merging into `main` starts the push run that builds the image, which carries the upstream tag and commit so the running container can report what it is, and publishes the dev pre-release.
5. **Roll deliberately.** Swapping the image replaces a running service. Keep the previous tag on the host for the way back, and do it when nobody is mid-session.
6. **Publish** the tag only with a green gate for that commit, and only after the roll has been observed working.

## The way back

Before the merge, close the re-pin pull request and delete its branch; `main` never moved. After it, the previous image tag stays on the host: rolling back is pointing the compose file at it and recreating the stack, which is the same operation as shipping, in reverse.
