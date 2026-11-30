# ao stand

The Stand is the screen the user reads instead of status tables in your replies:
a tab beside your chat, and "Waiting on you" on the app's Home page across all
projects and linked computers. Only a project orchestrator can change it.

## What goes on it

- `--group you`: something only the user can do or decide. It shows as a card
  with your options as buttons.
- `--group others`: something that runs or waits on someone else (CI, a store
  review, a third party). It shows as one compact row.

Do not add what AO shows by itself: live workers and their state, running or
paused reviews, pull request checks and reviews, usage-limit pauses and
Autopilot parked items.

## Syntax

```text
ao stand set --id <slug> --group you|others --title "<text>"
             [--detail "<text>"] [--who "<text>"] [--link <url|ao://...>]
             [--option "label|recommended"]... [--command "<text>"] [--confirm]
ao stand rm --id <slug>
ao stand ls [--all] [--json]
```

- `--id` is your own slug (`merge-export`). Setting the same id again updates
  the item; setting identical content changes nothing.
- `--title` and `--detail` are read with no other context, also on a phone: say
  what the thing is in plain words, why it matters and what happened. Titles are
  at most 240 characters, details 600.
- `--option` adds an answer button (at most 6, group `you` only); mark your
  recommendation with `|recommended`.
- `--command` is text the user can copy. AO never runs it.
- `--confirm` asks the user to confirm before a button sends the answer. Use it
  for anything hard to undo.

**Examples:**

```bash
ao stand set --id merge-export --group you --title "Merge the invoice export?" \
  --detail "Customers can download invoices as CSV. CI is green, the review approved it." \
  --option "Merge now|recommended" --option "Wait" --confirm \
  --link https://github.com/acme/shop/pull/42
ao stand set --id gh-login --group you --title "Sign in to GitHub on this PC" \
  --command "gh auth login"
ao stand set --id store-review --group others --title "App Store review of 1.4" \
  --who Apple --detail "Submitted this morning."
```

## Answers

The user picks an option, presses "Gedaan" (done) or writes their own words.
You receive:

```text
Antwoord op '<title>': <label, "Gedaan" or their text>
```

A button only sends the answer: nothing is done until you do it. It arrives like
other AO messages, so before anything hard to undo, check that `ao stand ls`
shows that answer on the item. Act on it, then `ao stand rm --id <slug>`, or
update the item (for example to group `others` while a worker carries it out). An
answered item disappears by itself after a few hours.

A card closes only that way, or when you update or remove it. When the user answers
you in the chat or a terminal instead, AO closes no card: remove it yourself
(`ao stand rm --id <slug>`, or `ao notify-user --clear` for the question card).

## Together with notify-user

`ao stand set` does not notify the user. When your turn ends needing them, also
run `ao notify-user --waiting "<question>" --item <slug>`: the notification
points at the item you already set. Without `--item`, the question becomes its
own card.

Answering that card answers your question. Answering any other card leaves the
question open. Only an unanswered `you` item can be that card; otherwise the
question gets its own.

While AO cannot confirm that an answer reached you, the card stays open, says so
and is not sent again. This also happens when the answer did arrive but your
terminal agent cannot acknowledge a message, or was busy: act on it and remove or
update the item. Update the item to ask anew.
