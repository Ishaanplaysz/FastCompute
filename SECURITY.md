# Security

## Please read first

FastCompute is an **Alpha** (an early test version). We built in as much safety as we could:

1. Tor onion routing hides the IP addresses of hosts and renters
2. an encrypted, authenticated tunnel between the two apps
3. SSH inside the tunnel for the mini-PC
4. the mini-PC itself, a separate virtual computer whose only way out is a filtered pipe to the renter's PC
5. an encrypted private disk inside the mini-PC (the key stays on the renter's PC)
6. rules against cheating, bots and illegal use, with bans

But **FastCompute can not guarantee a completely safe workspace**, for hosts or for renters. No app can. For
example, a very determined host could still look at the memory of a running mini-PC (home PCs can't stop that).
Use FastCompute at your own risk: only share what you are okay with sharing, don't share a work or school PC, and
never keep important or secret files on a rented PC. See also the Terms (`legal/terms.txt`).

## Found a security problem?

Please **do not** write it on the Issues or Discussions pages (everyone can read them). Email
**Support.FastCompute@gmail.com** with:

* what the problem is and how to make it happen
* which version (V0.0.1.6, for example) and which app (PC or phone)

We will answer as soon as we can and fix real problems in the next version. Please give us time to fix it before
you tell other people about it.

## Supported versions

Only the newest version gets fixes. The apps tell you when an update is ready, and versions that are too old stop
working ("out of support") until you update.
