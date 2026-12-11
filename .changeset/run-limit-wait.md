---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

A run limit can hold a call for a few seconds while another call holds its slot (engine level 12): `wait: <seconds>`, from 1 to 10.

- **Bounded, never for a person:** the hook asks the lease store again every 250 ms, before it takes the run's lock, and lets the call in as soon as a slot frees. When the time is up it denies, naming the holder: `This call waited 5 s for a slot; retry after about 5 s.`
- **The cap fits every host:** Copilot's hook has 20 s, past which a call goes through, and the hook may also wait 5 s for its run's lock and 3 s for a control plane.
- **Only a limit the hook counts that denies:** across the project or the machine, without `mode: warn`. A call refused by several limits waits for the least `wait` among them, and not at all when one doesn't wait.
- The docs now say "nothing waits for a person" where they said "nothing waits".
