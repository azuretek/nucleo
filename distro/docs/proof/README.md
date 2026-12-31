# Proof

Evidence for a claim, one directory per claim, so a reader can check rather than take our word. Name the directory for the claim and put the smallest thing that settles it inside: a log, a short report, or both. Nothing here is private, because this repository is public.

| Claim                                                                        | Evidence                                 |
| ---------------------------------------------------------------------------- | ---------------------------------------- |
| The pinned release compiles from our own source                              | [clean-pin-build/](clean-pin-build/)     |
| Every adaptation point for the patch series is known before a build          | [adaptation-points/](adaptation-points/) |
| How long a gateway restart leaves the port closed                            | [restart-window/](restart-window/)       |
| A lock record left by the old pin refuses a roll, and recover-lock clears it | [legacy-lock-roll/](legacy-lock-roll/)   |
