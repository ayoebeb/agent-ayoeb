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
             [--category decide|test|do|later|info] [--due YYYY-MM-DD]
             [--detail "<text>"] [--who "<text>"] [--link <url|ao://...>]
             [--option "label|recommended"]... [--command "<text>"] [--confirm]
ao stand rm --id <slug>
ao stand ls [--all] [--json]
```

- `--id` is your own slug (`merge-export`). Setting the same id again updates
  the item; setting identical content changes nothing. Check `ao stand ls` first
  and update the item that is already there instead of adding a new one, and
  remove an item as soon as it is settled.
- `--category` is required in practice for every item of group `you`: it is the
  section the user finds the item in. An update replaces the whole item, so pass
  it again when you update one.
  - `decide`: a choice only the user can make. Only these count in the badge.
  - `test`: something the user tries and reports on.
  - `do`: something the user does themselves (restart, sign in, run a command).
  - `later`: nothing now. Add `--due YYYY-MM-DD` when it has a date; it starts
    counting three days before that day.
  - `info`: good to know, no action needed.
- `--title` and `--detail` are read with no other context, also on a phone. Keep
  the title short, about 60 characters (the card shows one line; the limit is
  240), and put the rest in the detail (at most 600). Start the detail with the
  one thing the user does next, then why, in plain words: at most 5 short
  bullets, no jargon and no internal ids (session ids, branch names, PR numbers,
  file paths, code names).
- `--option` adds an answer button (at most 6, group `you` only); mark your
  recommendation with `|recommended`.
- `--command` is text the user can copy. AO never runs it.
- `--confirm` asks the user to confirm before a button sends the answer. Use it
  for anything hard to undo.

**Examples:**

```bash
ao stand set --id merge-export --group you --category decide --title "Merge the invoice export?" \
  --detail "Customers can download invoices as CSV. CI is green, the review approved it." \
  --option "Merge now|recommended" --option "Wait" --confirm \
  --link https://github.com/acme/shop/pull/42
ao stand set --id gh-login --group you --category do --title "Sign in to GitHub on this PC" \
  --command "gh auth login"
ao stand set --id store-review --group others --title "App Store review of 1.4" \
  --who Apple --detail "Submitted this morning."
```

## Explaining a card

"Show explanation" on the card shows, inside the card, the answer of the turn in which
you last created or changed it (with a link to that place in your chat). Explain the
item in that turn's reply: that is what the user reads for the full story.

## Answers

The user picks an option, presses "Gedaan" (done) or writes their own words.
You receive:

```text
Antwoord op '<title>': <label, "Gedaan" or their text>
```

Three rules:

1. **An answer is only a message.** Nothing is done until you do it. The card
   stays, collapsed to "Sent: ..." without buttons, and your `notify-user`
   question stays open.
2. **A card goes away only** when you remove it (`ao stand rm --id <slug>`, or
   `ao notify-user --clear` for the question card), when the user dismisses it,
   or a few hours after it was answered.
3. **Setting an item with new content opens it again.** Setting identical content
   changes nothing.

So after an answer: act on it, then remove the item or update it (for example to
group `others` while a worker carries it out), and run `ao notify-user --clear`
if it answered your question.

The answer arrives like other AO messages, so before anything hard to undo, check
that `ao stand ls` shows that answer on the item. "(delivery not confirmed)" there
means sending did not return successfully; the answer is not sent again.

## Together with notify-user

`ao stand set` does not notify the user. When your turn ends needing them, run
`ao notify-user --waiting "<question>"`. That question is a card of its own, one
per orchestrator, which the user answers in words:

- No item covers it and it covers no item, so do not `ao stand set` the same
  question as well. When an item already holds it, run
  `ao notify-user --waiting "<question>" --no-card`: the user is notified and no
  second card appears. A card of your earlier question is removed.
- The same words again change nothing, also while an answer is on its way. New
  words open it again.
- `ao notify-user --clear` removes it.
