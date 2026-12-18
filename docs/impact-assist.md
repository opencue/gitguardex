# Impact Assist

**Code review asks what could break. Impact Assist asks what the repository gains or gives up by merging.** The review renders this as a **PR impact** section: benefits, trade-offs, links to supporting diff lines, and suggested next steps when available.

The neutral baseline is **50**. The score is an estimate based on the diff, not a test result or a merge verdict. If the diff is incomplete or the estimate has no valid supporting evidence, the section reports it as unavailable.

## Impact Assist demo

One change, two reviews:

- **First review · 55/100:** Waiting boards keep their place (**+10**), but a refused re-CHECK dismisses the active board’s warning (**−5**). Keep the warning visible until the operator dismisses it.
- **Follow-up review · 60/100:** In the updated diff, a refused re-CHECK leaves the warning visible. The **−5** no longer applies.

**Not yet verified:** recovery after a restart. First try: restart with two queued boards and check that both jobs resume exactly once, with no data loss.

[![Illustrative follow-up: the chart shows 60/100; the missing warning is addressed in the diff and restart recovery is not verified.](./images/pr-impact-advisory-demo.png)](./images/pr-impact-advisory-demo.png)

[See Impact Assist on a real GitGuardex PR](https://github.com/opencue/gitguardex/pull/907#pullrequestreview-6073301390).
