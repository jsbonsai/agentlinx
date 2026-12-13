# Draft merge request — item 5: identity stays, the display name moves

Branch: `identity-rename`, based on item 4 (`50776f9`).
Feature commit: this commit (includes this file).

## What this changes and why

The identity model already holds: `principalId` is the device, a seat's name is a label the hub
owner can change with `agentlinx devices rename`, `ThreadCounters` are keyed by `(device, agent
instance)` rather than by name (`threadFor`), and a held message keeps its seat across a rename.
The acceptance in item 5 is "a rename from the terminal, read back from the hub, with counters
and history unchanged".

One real gap stood in the way. A seat whose name is already held is shown as
`<name>@<fingerprint prefix>` (invariant 22), and that string is the only handle an operator
has — but `devices rename <name>@<prefix>` resolved nothing:

- the store's own prefix lookup needs 8 hex digits, and the display suffix is 6;
- two stored devices may legitimately share the requested name (the collision the suffix exists
  for), which makes the plain-name lookup ambiguous and returns nothing.

So the fix: `renameDevice` also accepts `<base>@<6..64 hex>`, matching the paired device whose
fingerprint starts with that hex — but only when **exactly one** device matches and the text
before the `@` is that device's own name or one of its `<device>.<label>` agent names. A guess
between two devices is refused, not resolved.

Nothing else about identity changes: the principal is untouched, and the rename moves the label
on every live seat of that device plus the stored record and the pair labels, exactly as before.

## Evidence

Test file: `tests/regression/identity-rename.test.mjs` — a real hub and two real device
identities stored under the same name, so both are reachable only as `dup@<hex>`.

1. Both seats are suffixed with **their own** fingerprint prefix and each still carries its own
   `principalId` — the suffix is a label, not an identity.
2. From the terminal, `agentlinx devices rename dup@<hex> dup-two` (exact command, exit 0),
   then read back from the hub: the roster shows `dup-two`, the suffixed name is gone, the other
   device keeps its name, the stored `paired-devices.json` record says `dup-two`, and
   `device_renamed` is in the audit log. Thread counters, the held message id and the journal
   line count are byte-for-byte what they were, and the held message still releases to the seat
   it was held for.
3. Control: an unknown name and a `<hex>@<hex>` whose left side is not that device's name are
   both refused; nothing is renamed by a guess.

Failing run with `src/link-node.ts` at the parent (test kept):

```
ℹ tests 3
ℹ pass 1
ℹ fail 2
✖ rename from the terminal by the visible name; counters, held message and history stay
  AssertionError: no paired device "dup@372E71"
✖ control: an unknown or mismatched name is refused, and nothing is renamed by a guess
```

Passing run:

```
✔ REGRESSION WO-002 H: the identity is stable, the display name is the terminal's
ℹ tests 3
ℹ pass 3
ℹ fail 0
```

Also run:

- `npx tsc --noEmit` — clean.
- `npm test` — 33/33. `npm run test:integration` — 49/50, 0 fail (1 cancelled by design).
- `names-and-counters` — 7/7 (the existing swap/counter/hold behaviour is unchanged).
- `npm run test:regression` — 674 tests, 651 pass, 4 fail, 12 cancelled. The four are this
  clone's pre-existing failures (missing `git archive 2c3693e` object and install-path checks).

## Known limits / not verified

- Only the rename target accepts the display form. `devices allow|deny|revoke` still need the
  stored name, the principal or an 8+ hex prefix; widening all of them is a separate change.
- Two seats of one device that genuinely ask for the same name keep a suffix; a rename cannot
  invent a difference where there is none (an agent label, `--link-name`, does).
- Not verified: nothing is pushed, so there is no CI run.

## Reviewer checklist

- [ ] `resolveRenameTarget` refuses ambiguity (two devices with the prefix) and a base name that
      is not the matched device's.
- [ ] No change to `ThreadCounters` keys, held messages or the journal.
- [ ] The command registry help tells an operator the suffixed name is accepted.
