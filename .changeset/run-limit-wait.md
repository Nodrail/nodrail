---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

A run limit can hold a call for a few seconds while another call holds its slot (engine level 12): `wait: <seconds>`, from 1 to 10.

- **Bounded, never for a person:** the hook looks at the lease stores every 250 ms without their locks, before it takes the run's lock, and asks for the slot only once every store looks free. A waiting call holds nothing. When the time is up it denies, naming the holder: `This call waited 5 s for a slot; retry after about 5 s.`
- **The cap fits every host:** the whole check keeps to its wait plus 1 s, lock waits included; with the run lock's 5 s that stays under Copilot's 20 s hook limit, past which a call goes through.
- **Only a limit the hook counts that denies:** sessions, dispatches or calls across the project, or anything across the machine, without `mode: warn`. A call refused by several limits waits for the least `wait` among them, and not at all when one doesn't wait.
- The docs now say "nothing waits for a person" where they said "nothing waits".
