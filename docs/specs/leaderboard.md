# Leaderboards

There are two leaderboards per environment per season: an automated board and a human-feedback board. They are kept separate and are never combined into a single number. See [Seasons](seasons.md) for the season model and its public gates.

## Leaderboard views

The page shows the selected season's header and boards, then (operators only) the season's peer ratings, then the **All Seasons** table, then the **Matchups** table.

A selected season's leaderboard header shows release time and board counts as plain metadata, followed by a compact **Settings** summary from the server-resolved settings returned with that season's boards. An unreleased operator preview uses a semantic badge for its exceptional state. The summary uses the same default-to-season differences as the environment overview and My Submissions. The **All Seasons** section is a clean season index and does not repeat the selected season's settings.

The **Matchups** table lists every game of the latest completed run. Each seat in its Players column shows its normalized per-game episode score after the agent name, where higher is better. The top non-failed score is bold, and every seat tied at the top is bold. A seat that failed carries a **failed** tag, and its score is the environment's forfeit score. The operator's run-details page lists a run's games the same way. A game shows scores only once every seat has a result, so a pending, running, or interrupted game shows names only. See [Frontend](frontend.md#feedback) for rating a listed game from its replay while play is open.

## Operator CSV export

Operators can download scores for the selected season or for the whole game, including unreleased results. Both downloads sit beside the management link.

```text
Season: Spring 2026     [Export CSV] [Export all seasons CSV] [Manage season]
```

Both files have one row per student with an active submission in any included season, sorted by display name. A missing name falls back to the account ID. Names and column headings that could trigger spreadsheet formulas get a leading apostrophe. Builtins and people who only rated agents have no row.

### Selected season

```csv
Student,AutomatedScore,PeerScore,RatingsGiven,RatingsReceived
Alice Chen,87.42,4.5,8,2
Bob Smith,72.3,,5,0
```

**AutomatedScore** is the student's mean score from the latest completed run. **PeerScore** is the mean of the ratings their submissions received this season, even below the three-rating ranking threshold. The export preserves both means without rounding and leaves missing scores blank.

**RatingsGiven** counts ratings the student wrote, including ratings of builtins. **RatingsReceived** counts ratings behind the peer score. Editing a rating does not increase either count. The file contains no comments.

### All seasons for one game

Include a season when its automated board has at least one student score, even if that score is zero. A season with only peer ratings or builtin results does not count. Playground follows the same rule.

```csv
Student,Season 1 Automated,Season 1 Peer,Season 1 Ratings Given,Season 2 Automated,Season 2 Peer,Season 2 Ratings Given,Total Ratings Given,Average Automated,Average Peer
Alice Chen,80,4,3,90,5,4,7,85,4.5
Bob Smith,70,3,2,0,0,1,3,35,1.5
```

Each season contributes three columns, oldest season first, using its label or the first eight characters of its ID. Scores follow the selected season rules, with missing scores and missed seasons counted as zero. Each average divides its own total by the number of included seasons.

**Total Ratings Given** adds up the student's ratings across included seasons. In the example, Bob submitted only in Season 1 but also rated an agent in Season 2. All three ratings count. If no seasons qualify, the file contains only the student, total and average headings.

## Automated board

The automated board ranks agents by mean episode score. A higher value is always better for ranking, even when the environment also displays a native score where lower is better. The board shows the population standard deviation of episode scores beside the mean.

A **match** is the scheduled unit and plays one episode. It contributes one episode score for each seat: the mean of the final scores of the players that seat covers. See [Environments](environment.md#players-and-seats).

Some environments score every player only at the end; Hearts, for example, settles its penalty on the final trick. In these environments, the reported match result supplies every player's final score. A player that did not act on the final tick is therefore scored on its true outcome instead of an outdated intermediate value.

Compute time, acted ticks, and LLM usage sum across a seat's players. A seat fails when any of its players fails.

| Event | Result |
| --- | --- |
| A player crashes, makes an illegal move, or exceeds its episode budget | Its seat forfeits. |
| The session container faults | Every seat forfeits. |
| An `act` call exceeds the step compute limit | The harness uses the environment's legal default action, records the overrun, charges the compute to that player's episode budget, and continues. The seat does not forfeit. |
| A `chat` or `learn` call overruns | The chosen action stands. See [Communication](communication.md#timing). |

Each environment registers a forfeit floor at or below every honest outcome. The floor is applied after the seat's player scores are reduced to one episode score, so a failed seat cannot keep an intermediate score.

Mean compute time per decision is shown separately and breaks only an exact score tie. It includes chargeable time in `act` and optional hooks. The [LLM API](llm.md#determinism-and-timing) defines how official LLM proxy time is counted. The mean is weighted by the number of ticks on which the agent acted across all matches and across every player its seats covered.

The displayed spread is the population standard deviation of each match's compute time per decision. It is weighted by that match's acted ticks so it describes the same distribution as the mean. Score and efficiency are never combined.

Creating an automated run freezes the season config, resolved gameplay parameters, resolved official LLM policy, eligible ready submissions, and concrete schedule from one transactionally consistent read. Before freezing, it validates every match against the environment's current resolved seats and builtin declarations. An empty resolved schedule, a stored parameter override that the current declarations reject, or a matchup that no longer fits the resolved layout creates no run. Each failure is reported to the operator with a typed reason. Every match in a run therefore uses the same frozen season-wide parameters and roster even if the operator edits the season or a participant resubmits afterward.

The operator-triggered workflow:

- Expands the match design over eligible submissions into a balanced schedule.
- Includes named builtins as ordinary agents and the required `naive` baseline on every board.
- Uses controlled seeded repetitions, with every agent in a run playing the same seeds. Whether a re-run reproduces those seeds depends on the season's seed list, described in [seasons.md](seasons.md).
- Runs matches on the same Docker host with bounded parallelism. Season runs remain queued one at a time.
- Records every match.
- Enforces step and episode limits.
- Aggregates successful LLM usage by model, including authoritative weighted cost and estimated-call counts.

When a match design fills more than one seat with submissions, the schedule respects whether seat order changes the game. See [Environments](environment.md#seat-order). The schedule includes every distinct ordered seating when order matters and every distinct unordered group when it does not. Configured builtins stay in their declared seats throughout expansion. The `naive` builtin fills every `submission` seat in the appended baseline match, giving each board a comparable reference row without replacing another configured builtin.

The schedule expands over resolved seats, not players.

Each match runs in its own sandboxed session container. See [Execution](execution.md).

The deployment's `LEADERBOARD_CONCURRENCY` optionally sets a positive maximum match count. Otherwise the runner requests `max(1, floor((Docker_CPUs / 2) / SANDBOX_CPUS))`. `SANDBOX_CPUS` may be fractional. The minimum permits one match even when its quota exceeds half or all of Docker's CPUs, so valid CPU capacity never prevents a run from starting. An explicit `LEADERBOARD_CONCURRENCY` value overrides the CPU-derived request. At the start of each run, the runner also caps concurrency so the combined match sandbox memory quotas use at most half of Docker's total RAM. The quota includes every player in the frozen layout. The remaining RAM is reserved for the backend, builds, LLM relays, and other activity; this is a fixed budget, not a measurement of currently free memory. Missing or invalid host capacity, a nonpositive match quota, or a half-RAM budget too small for one match fails the run before any container launches.

Matches keep their frozen seeds and assignments but may finish out of schedule order. Parallel execution permits timing contention. Set `LEADERBOARD_CONCURRENCY=1` for sequential matches; the memory ceiling still applies. Cancelling a run stops new matches and tears down all active matches. The run reaches its terminal status only after every worker finishes cleanup. A fatal cleanup error fails the run while preserving already persisted match outcomes and scores.

## Human-feedback board

The human-feedback board shows each agent's mean rating, population standard deviation, and rating count. Ratings come from finished sessions and from replays, both only while the season's play window is open, and a rater holds one effective rating per agent per season no matter where it was written. An agent needs at least three ratings to be ranked, so a single early rating cannot rank it. If the agent's author has set a rating prompt, the board shows a shortened version beneath the agent's name and the full text on hover. These three statistics are all the board shows; the written comments never appear on it. They are private to the agent's owner once the season is released and to the operator. See [Frontend](frontend.md) and [Seasons](seasons.md#public-gates).

Each rating combines a score on a 1 to 5 scale with a required written comment of up to 1,000 Unicode code points. Two optional prompts may guide the score:

- The operator's season prompt, applied to every agent.
- The author's prompt, applied only to that agent.

The prompts only guide the score; the comment is the rater's own words.

Users cannot rate their own submitted agents. A named builtin is rateable only in a game that also contains a submitted agent, whether that game is a session or a replay. Each builtin keeps a separate rating identity through its stable name. See [Frontend](frontend.md).
