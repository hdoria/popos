# Check the PostgreSQL fixtures against the original core

Use this optional check when reviewing a change to a recorded expectation. It runs the original SQLite scenarios from `74f631e6` in a temporary directory with fictional data and fake engines. The [PostgreSQL proof](postgres-proof.md) runs separately with SQLite disabled. Neither the proof nor CI needs this checkout of the original core.

Run the block in `sh` from the repository root with Node.js 24, dependencies already installed and the commit available locally. It needs no Docker, PostgreSQL, build or downloads. The line ranges select the original setup, scenarios and projections, skipping the PostgreSQL setup and calls. They apply only to the pinned commit.

```sh
(
set -eu
ref=74f631e6f791293b74fad14611af882433e947a7
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git archive "$ref" src locales config package.json vitest.config.ts test/helpers | tar -xf - -C "$tmp"
cat >> "$tmp/test/helpers/worker-temp.ts" <<'EOF'
import { vi } from 'vitest'
vi.mock('node:os', async load => ({ ...await load(), userInfo: () => ({ username: 'Owen' }) }))
EOF
mkdir "$tmp/node_modules" "$tmp/test/fixtures"
ln -s "$PWD"/node_modules/* "$tmp/node_modules/"
cp -R test/fixtures/postgres-* "$tmp/test/fixtures/"
cp test/helpers/postgres-opening-fixture.ts "$tmp/test/helpers/"

select_history() {
  git show "$ref:test/postgres-$1.test.ts" | sed -n "$2" > "$tmp/test/reference-$1.test.ts"
}
select_history closed-channel '1,145p;183p;200,264p'
select_history channel-revocation '1,177p;253,254p;274,333p'
for name in closed-channel channel-revocation; do
  cat >> "$tmp/test/reference-$name.test.ts" <<EOF
      expect(sqlite).toStrictEqual(expected)
    }, 30000)
  })
import expected from './fixtures/postgres-channels/$name.json'
EOF
done
select_history invites '1,45p;352,419p;438,440p;444p;446,448p'
cat >> "$tmp/test/reference-invites.test.ts" <<'EOF'
      expect(joinedView).toStrictEqual(expected.joinedView)
      expect(addedView).toStrictEqual(expected.addedView)
    })
  })
import expected from './fixtures/postgres-invites/openings.json'
EOF

select_history opening '21p;23,24p;37p;40,45p'
cat >> "$tmp/test/reference-opening.test.ts" <<'EOF'
import { vi } from 'vitest'
import { referenceOpening } from './helpers/postgres-opening-fixture'

it('matches the four historical openings at each size', async () => {
  expect.assertions(13)
  const h = Date.UTC(2026, 0, 5, 12, 1)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(h)
  const install = await bootInstall().finally(() => clock.mockRestore())
  expect(install.heritageAt).toBe(h)
  writeHistory(install)
  const rooms = ['general', 'dm-owner', 'ops', 'project-x', 'member-and-peer', 'dm-member', 'dm-peer']
  const offsets = [-60000, -60000, 4, 5, 6, 7, 8]
  const ids = new Map(Object.entries(install.ids).map(([name, id]) => [id, name]))
  ids.set(install.routineId, 'daily')
  Array.from(install.conversations.keys()).forEach((id, i) => ids.set(id, rooms[i]))
  for (const size of [11, 100, 1000]) {
    fillConversations(install, size)
    for (const who of EVERYONE) {
      const { snap } = await open(install.core, install.ids[who])
      const view = JSON.parse(JSON.stringify(snap, (_, value) => ids.get(value) ?? value))
      for (const c of view.conversations) {
        const extra = Number(c.id.slice('filler-channel-'.length))
        c.createdAt = h + (offsets[rooms.indexOf(c.id)] ?? 20 + extra)
        for (const p of c.people ?? []) p.since = c.createdAt
      }
      expect(sortedPeople(comparable(view)), who + ' at ' + size).toStrictEqual(referenceOpening(who, size))
    }
  }
}, 60000)
EOF
cd "$tmp"
env -i PATH="$PATH" HOME="$tmp" TMPDIR="$tmp" \
  node node_modules/vitest/vitest.mjs run test/reference-*.test.ts --no-cache --silent
)
```

Expect **two passing and two failing tests**, so the command exits with an error. The invite and opening tests pass. The two channel tests fail on one deliberate difference: the historical core sent a conversation to every reader when one of them marked it read, and the fixtures keep that event only for the reader ([why](postgres-proof.md#reference-behavior)). Their diffs must show those `conversation` events and nothing else. Any other difference prints in the same way and is a real one. The temporary directory is removed on exit. The check never updates the fixtures.

- The two [channel fixtures](../test/fixtures/postgres-channels/) cover the complete normalized scenarios, including refusals, events, unread counts and reconnects.
- The [invite fixture](../test/fixtures/postgres-invites/openings.json) covers the guest's view on joining and after the keeper adds them to the closed channel.
- The [opening fixture](../test/fixtures/postgres-opening/reference.json) expands through the current `referenceOpening` helper. The historical core supplies all four snapshots at 11, 100 and 1,000 conversations, before any read marks. The comparison fixes the first invite, maps generated ids and standardizes creation and join times. It keeps message order, including ties, and the original [missing cursors](postgres-opening.md#the-one-difference-from-sqlite).

This checks the recorded views only. Use the PostgreSQL proof for the database seed, cursor correction, restarts and assertions outside the fixtures.
