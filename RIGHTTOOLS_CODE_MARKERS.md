# RightTool features in the code: API (newgl-api)

Every place in the code that comes from a RightTool feature has a comment in this exact form:

```
// RIGHTTOOL #<number> <feature name>
```

(In CSS: `/* RIGHTTOOL #... */`; in JSX: `{/* RIGHTTOOL #... */}`.) The number and name come from the RightTool settings list. To find everything inspired by RightTool, search the code for `RIGHTTOOL #`. To find one feature, search for its number, for example `RIGHTTOOL #159`.

Where a comment says "closest implementation" or "covered by", our app reaches the same goal with its own screen, not a copy of the RightTool one.
Line numbers below were generated from the markers and shift as the code changes; the markers themselves are the source of truth.

Features marked in this repo: **2**.

| # | RightTool feature | Where in the code |
|---|---|---|
| 39 | Void Memo Automation | `src/application/services/transaction-service.ts:223` |
| 116 | Custom Void Memo Automation Name | `src/http/routes/transactions.ts:287` |

The rest of the RightTool work is in the web app repository (`quickslike`), where the full list is kept in `RIGHTTOOLS_CODE_MARKERS.md`.
