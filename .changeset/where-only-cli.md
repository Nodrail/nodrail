---
"@nodrail/cli": minor
---

Gates whose requirements decide on `where` alone, with no `verdict`, as `@nodrail/sdk` now allows (engine level 7):

- **`nodrail contracts explain`.** Such a requirement reads "builder gives a valid receipt", followed by its `where` conditions. A receipt's readers list the conditions with no empty verdict list.
- **`nodrail plan`.** A connected project is told that a gate needs the verdict the contract keeps local only when the gate names verdicts. A gate on `where` alone is told about each local field it reads, as before.
- **Locks.** `nodrail.lock.yaml` asks for engine level 7 when the effective policy has a requirement without `verdict` or a receipt with no verdict role, including one declared in `nodrail.yaml`. An older `nodrail` then asks to be updated. Other projects keep their lock byte for byte.
