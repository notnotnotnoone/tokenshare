# Squads redesign

Status: built on `feat/direct-squad-shares`, on top of 0.4.1. Not released.

A squad is the people you share with, not a pool. You invite someone once, then share straight to
them, with no code to copy or paste.

## Groups

- You can be in several groups, with a switcher once you have more than one. The switcher only
  changes who you are looking at. Everything shared with you keeps working.
- "Duo" is only a label for a group of two. It becomes a squad when a third person joins, and the
  same invite keeps working.
- A name is optional. Without one, a group shows its members' names.
- In a group of two, "Everyone" is hidden because it would mean the same person.
- Joining gives nobody access to anything until someone shares.
- Everyone in a group sees how much the others have left on their own 5-hour and weekly limits.
- Someone in two of your groups is one person. A share with them shows in both and counts once.

## Sharing

- A share goes to one person, or to Everyone: the people in that group when it is sent. People who
  join later are not included.
- Everyone draws from one amount, first come, first served.
- One form for a person, Everyone and one-time codes: today's full Share form and defaults, without
  the name field when the person is already picked. One-time codes still ask for a name.
- The squad pool, its form and the one-tap "Add 20%" buttons are gone.
- There is no way to ask for a share in the app.

## Receiving

- The first share for each person and tool has to be accepted. Later top-ups go straight in.
- With Everyone, each person accepts separately.
- A length of time starts when the share is accepted. For Everyone, it starts at the first accept.
  A share that ends at a limit's reset still ends then.
- If the other person is offline, the share waits and arrives when both are online. The sender sees
  that it is waiting and can cancel until it is accepted.
- T3 Code has one entry per person and tool, such as "Sam's Claude Code", always on that person's
  account. It goes away when the share ends. Two people with the same name are told apart.

## One-time codes

- For people outside your groups. Making one moves to a small menu.
- People you have swapped codes with show under "Not in a squad".
- One paste box takes invites and codes.

## Screens

- The board stays. One large people tile replaces the Squad, Friends and Borrowed tiles. Limits,
  live, lent, resets and the ledger keep theirs.
- First run keeps "Use a friend's plan" / "Share mine" and the checklist, reworded for squads. It
  ends on joining with an invite or starting a group.

## Updating from 0.4.1

- Squads, their members and one-time codes carry over.
- Shares sitting in pools end, and "Claude Code (Squad name)" leaves T3 Code. Threads that used it
  can't continue.
- Everyone in a group has to update before they can share this way.
