/**
 * The operator-gated admin HTTP API (Stage 6.3): the stable contract the admin console and any
 * headless client drive. It declares and configures seasons, flips the three independent gates
 * (submission window, public play window, release status), triggers and re-runs the workflow,
 * inspects status, and streams a running run's container logs over WebSocket.
 *
 * Every route here lives under `/api/admin` and is gated by one `onRequest` operator guard on the
 * encapsulated plugin, so there is a single authorization choke point rather than per-route code. A
 * non-operator gets `403 not_operator` before any work runs. The public board/history reads do not go
 * through this prefix (see `leaderboards/routes.ts`); they only ever return released seasons, so
 * unreleased results cannot leak no matter the caller.
 *
 * Route shape note: the plan sketched action endpoints as `…/submissions:open`. Fastify's router
 * parses a mid-segment colon as a path parameter (so `:open` and `:close` collide as one route), so
 * the open/close/cancel actions are modeled as path segments (`…/submissions/open`) instead — the
 * same contract, expressed in a form the router accepts.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGzip } from 'node:zlib'
import { agentRefKey } from '@game-sandbox/schema/board'
import {
  type EnvironmentMeta,
  type ResolvedLayout,
  resolveLayout,
} from '@game-sandbox/schema/environment'
import {
  normalizeSeasonDescription,
  RATING_PROMPT_MAX,
  seasonDescriptionViolation,
  TEMPLATE_REPO_BRANCH_MAX,
  TEMPLATE_REPO_URL_MAX,
} from '@game-sandbox/schema/seasons'
import type { FastifyInstance, FastifyReply } from 'fastify'
import tar from 'tar-fs'
import { z } from 'zod'
import type { RequestIdentity } from '../auth/identity.js'
import { enrichAgentRef, type UserDirectory } from '../auth/users.js'
import { DEPS_VERSION } from '../build/deps-version.js'
import {
  isSafeTemplateBranch,
  isSafeTemplateRepoUrl,
  type LlmOptions,
  type SandboxDefaults,
} from '../config/config.js'
import { resolveSeasonParameters } from '../environments/parameters.js'
import type { EnvironmentRegistry } from '../environments/registry.js'
import { resolveSeasonDisplaySettings } from '../environments/season-settings.js'
import { officialPolicy, resolveLlm, unavailableLlmAliases } from '../llm/config.js'
import type { DevelopmentKeyService } from '../llm/development-keys.js'
import {
  developmentCallPageView,
  parseDevelopmentPagination,
  participantTotalView,
} from '../llm/development-views.js'
import { asLlmError } from '../llm/errors.js'
import { modelCostWeights } from '../llm/types.js'
import type { UpstreamCaller } from '../llm/upstream.js'
import { appLogBuffer } from '../logging/log-buffer.js'
import { buildSchedule } from '../scheduler/build-schedule.js'
import {
  agentOwnerIds,
  gameOwnerIds,
  ownerIdsForRun,
  resultsByGame,
  runGameView,
  runSummaryView,
  runView,
  seasonView,
} from '../seasons/views.js'
import type { ClientSocket } from '../session/live-session.js'
import type { Rating, Storage, Submission } from '../storage/index.js'
import { agentKey, agentRefFromColumns } from '../storage/kysely/shared.js'
import type { DevelopmentLedgerStore } from '../storage/llm/development-ledger/store.js'
import { type MatchConfig, SeasonConfigSchema, type SeatSpec } from '../storage/season-config.js'
import { SnapshotMissingError, type SubmissionSnapshotStore } from '../submission/snapshot-store.js'
import { optionalField } from '../util/optional-field.js'
import { zodReason } from '../util/zod-error.js'
import type { RunEvent, WorkflowRunner } from '../workflow/runner.js'
import { registerAdminLlmRoutes } from './llm-routes.js'
import { registerAdminLogRoutes } from './log-routes.js'

/** The deployment's container defaults a season's `overrides.sandbox` may replace. */
export interface AdminSandboxDeployment {
  defaults: Pick<SandboxDefaults, 'cpus' | 'memoryMb'>
  /** Whether the deployment configured GPUs a season may lease. */
  gpuAvailable: boolean
}

/** Everything the admin routes need beyond the Fastify instance. */
export interface AdminDeps {
  storage: Storage
  environments: EnvironmentRegistry
  /** The background execution seam; the trigger enqueues onto it and the log stream subscribes to it. */
  workflowRunner: WorkflowRunner
  /** The identity seam; the single `requireAdmin` guard for this prefix consults it. */
  identity: RequestIdentity
  /** The dependency-set version a freshly declared season pins by default. */
  depsVersion?: number
  /** Versions the deployment can actually serve with a concrete session base image. */
  knownDepsVersions: ReadonlySet<number>
  /** The submission-snapshot store the download routes read (individual submission + whole season). */
  snapshots: SubmissionSnapshotStore
  /** The display-name directory; run/board/submission views batch their user ids through it. */
  userDirectory: UserDirectory
  /** Deployment aliases and defaults used to validate season edits and freeze run policy. */
  llm: LlmOptions
  /** The deployment upstream the operator LLM checks call, absent when no upstream URL is set. */
  llmUpstream?: Pick<UpstreamCaller, 'call' | 'listModels'>
  /** Container defaults for the editor's placeholders and GPU validation; absent means no GPUs. */
  sandbox?: AdminSandboxDeployment
  llmDevelopment?: {
    keys: Pick<DevelopmentKeyService, 'resolveReadPolicy'>
    ledger: DevelopmentLedgerStore
  }
}

/** A season label is a short operator-facing name; cap it so it stays a label rather than prose. */
const SEASON_LABEL_MAX = 100

/** The optional body accepted when declaring a season. */
const DeclareSeasonBodySchema = z.strictObject({
  label: z.string().nullable().optional(),
  deps_version: z.int().positive().optional(),
})

/** The body accepted when renaming a season; a null or empty label clears it back to unnamed. */
const RenameSeasonBodySchema = z.strictObject({
  label: z.string().max(SEASON_LABEL_MAX).nullable().optional(),
})

/** The optional body accepted when setting or clearing the operator rating prompt. */
const RatingPromptBodySchema = z.strictObject({
  prompt: z.string().max(RATING_PROMPT_MAX).nullable().optional(),
})

/**
 * The body accepted when setting or clearing the public Season description. Its length cap applies
 * after line-ending and separator normalization, so it cannot be expressed directly in Zod.
 */
const SeasonDescriptionBodySchema = z.strictObject({
  markdown: z.string().nullable(),
})

/** The body accepted when setting or clearing a season's template repository and branch. */
const TemplateRepositoryBodySchema = z.strictObject({
  template_repo_url: z.string().max(TEMPLATE_REPO_URL_MAX).nullable(),
  template_repo_branch: z.string().max(TEMPLATE_REPO_BRANCH_MAX).nullable(),
})

/** Trim an optional text field, treating an empty value as absent. */
function blankToNull(value: string | null): string | null {
  const trimmed = value?.trim() ?? ''
  return trimmed === '' ? null : trimmed
}

/** Whether a run is still in progress, so a re-run is refused and a cancel is meaningful. */
const IN_PROGRESS_RUN = new Set(['pending', 'running'])

/** Reduce a user id to a filesystem-safe token for an archive folder/filename (handles stay readable). */
function sanitizeForPath(value: string): string {
  const safe = value.replace(/[^A-Za-z0-9._-]/g, '_')
  return safe === '' ? 'submission' : safe
}

/**
 * The per-submission folder inside a season archive: `<name>-<id8>` (collision-free via the id
 * suffix), where `name` is the owner's display name from the admin Participant column, falling back
 * to the raw user id when the user has no name, both sanitized by `sanitizeForPath`.
 */
function submissionFolderName(submission: Submission, names: ReadonlyMap<string, string>): string {
  return `${sanitizeForPath(names.get(submission.user_id) ?? submission.user_id)}-${submission.id.slice(0, 8)}`
}

/** The download filename for a single submission's snapshot: `<name>-<id8>.tar.gz`. */
function submissionArchiveName(submission: Submission, names: ReadonlyMap<string, string>): string {
  return `${submissionFolderName(submission, names)}.tar.gz`
}

/** A static failure invalidates any archive left on disk by an earlier validation attempt. */
function snapshotCanBeExposed(submission: Submission): boolean {
  return submission.status !== 'static_failed'
}

/** The operator-facing metadata copied into a download (never any credential; the row holds none). */
function submissionMetadata(submission: Submission): {
  id: string
  user_id: string
  source_kind: string
  repo_url: string | null
  commit_sha: string | null
  ref: string | null
  status: string
  created_at: string
} {
  return {
    id: submission.id,
    user_id: submission.user_id,
    source_kind: submission.source_kind,
    repo_url: submission.repo_url,
    commit_sha: submission.commit_sha,
    ref: submission.ref,
    status: submission.status,
    created_at: submission.created_at,
  }
}

/**
 * Assemble a whole season's active submissions into one staging directory: each submission that has a
 * valid snapshot under its own `<name>-<id8>/` folder with a `submission.json`, plus a top-level
 * `season.json` index. A submission whose snapshot is missing or invalidated by a static failure is
 * listed in `skipped` rather than failing the archive. Returns the staging path for the caller to pack
 * and then remove. On any other error the staging dir is cleaned up before rethrowing.
 */
async function buildSeasonSubmissionArchive(
  deps: AdminDeps,
  season: { id: string; env_id: string },
): Promise<string> {
  const active = await deps.storage.listActiveSubmissionsBySeason(season.id)
  // One batched name lookup for the whole archive; a missing user simply omits the field.
  const names = await deps.userDirectory.namesFor(active.map((submission) => submission.user_id))
  const staging = await mkdtemp(join(tmpdir(), 'gs-season-'))
  try {
    const included: Array<{
      folder: string
      id: string
      user_id: string
      status: string
      user_name?: string
    }> = []
    const skipped: string[] = []
    for (const submission of active) {
      if (!snapshotCanBeExposed(submission)) {
        skipped.push(submission.id)
        continue
      }
      const folder = submissionFolderName(submission, names)
      const dest = join(staging, folder)
      try {
        await deps.snapshots.materializeInto(submission.id, dest)
      } catch (error) {
        if (error instanceof SnapshotMissingError) {
          await rm(dest, { recursive: true, force: true }).catch(() => undefined)
          skipped.push(submission.id)
          continue
        }
        throw error
      }
      await writeFile(
        join(dest, 'submission.json'),
        JSON.stringify(
          {
            ...submissionMetadata(submission),
            ...optionalField('user_name', names.get(submission.user_id)),
          },
          null,
          2,
        ),
      )
      included.push({
        folder,
        id: submission.id,
        user_id: submission.user_id,
        status: submission.status,
        ...optionalField('user_name', names.get(submission.user_id)),
      })
    }
    await writeFile(
      join(staging, 'season.json'),
      JSON.stringify(
        {
          season_id: season.id,
          env_id: season.env_id,
          submissions: included,
          skipped,
        },
        null,
        2,
      ),
    )
    return staging
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined)
    throw error
  }
}

/** Quote CSV delimiters and keep spreadsheet applications from treating names as formulas. */
function csvText(name: string): string {
  const safe = /^(?:[\t\r\n]|\s*[=+@-])/.test(name) ? `'${name}` : name
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe
}

/** Join the latest completed board and season ratings by student, including unscored submitters. */
async function seasonScores(deps: AdminDeps, seasonId: string) {
  const [active, board, ratings] = await Promise.all([
    deps.storage.listActiveSubmissionsBySeason(seasonId),
    deps.storage.getAutomatedBoard(seasonId),
    deps.storage.listRatingsBySeason(seasonId),
  ])
  const scores = new Map<string, number>()
  for (const { agent, mean_score } of board) {
    if (agent.kind === 'submission') scores.set(agent.user_id, mean_score)
  }

  const given = new Map<string, number>()
  const received = new Map<string, { total: number; count: number }>()
  for (const { rater_user_id, agent_user_id, score } of ratings) {
    given.set(rater_user_id, (given.get(rater_user_id) ?? 0) + 1)
    if (agent_user_id === null) continue
    const stats = received.get(agent_user_id) ?? { total: 0, count: 0 }
    stats.total += score
    stats.count++
    received.set(agent_user_id, stats)
  }

  const students = new Map(
    active.map(({ user_id: id }) => {
      const stats = received.get(id)
      return [
        id,
        {
          automated: scores.get(id),
          peer: stats ? stats.total / stats.count : undefined,
          received: stats?.count ?? 0,
        },
      ] as const
    }),
  )
  return { students, given }
}

async function csvStudents(deps: AdminDeps, ids: Iterable<string>) {
  const students = [...ids]
  const names = await deps.userDirectory.namesFor(students)
  return students
    .map((id) => ({ id, name: names.get(id) ?? id }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
}

async function leaderboardCsv(deps: AdminDeps, seasonId: string): Promise<string> {
  const { students, given } = await seasonScores(deps, seasonId)
  const lines = ['Student,AutomatedScore,PeerScore,RatingsGiven,RatingsReceived']
  for (const { id, name } of await csvStudents(deps, students.keys())) {
    const row = students.get(id)
    if (row)
      lines.push(
        [csvText(name), row.automated, row.peer, given.get(id) ?? 0, row.received].join(','),
      )
  }
  return `${lines.join('\r\n')}\r\n`
}

async function allSeasonsCsv(deps: AdminDeps, envId: string): Promise<string> {
  const seasons = await deps.storage.listSeasons({ envId, scope: 'all' })
  const columns = []
  const ids = new Set<string>()
  const header = ['Student']
  for (const season of seasons.reverse()) {
    if (!season.game_count) continue
    const scores = await seasonScores(deps, season.id)
    if (![...scores.students.values()].some((row) => row.automated !== undefined)) continue
    columns.push(scores)
    for (const id of scores.students.keys()) ids.add(id)
    const label = season.label || season.id.slice(0, 8)
    header.push(
      csvText(`${label} Automated`),
      csvText(`${label} Peer`),
      csvText(`${label} Ratings Given`),
    )
  }

  const lines = [[...header, 'Total Ratings Given', 'Average Automated', 'Average Peer'].join(',')]
  for (const { id, name } of await csvStudents(deps, ids)) {
    const cells = [csvText(name)]
    let automated = 0
    let peer = 0
    let totalGiven = 0
    for (const { students, given } of columns) {
      const row = students.get(id)
      const count = given.get(id) ?? 0
      const score = row?.automated ?? 0
      const rating = row?.peer ?? 0
      cells.push(String(score), String(rating), String(count))
      totalGiven += count
      automated += score
      peer += rating
    }
    lines.push([...cells, totalGiven, automated / columns.length, peer / columns.length].join(','))
  }
  return `${lines.join('\r\n')}\r\n`
}

/** Submission, rating and download routes share the admin instance's authorization guard. */
function registerOperatorSubmissionRoutes(admin: FastifyInstance, deps: AdminDeps): void {
  admin.get<{ Params: { envId: string } }>(
    '/environments/:envId/leaderboard.csv',
    async (request, reply) => {
      const { envId } = request.params
      if (!deps.environments.get(envId))
        return reply.code(404).send({ error: 'no such environment' })
      return reply
        .type('text/csv; charset=utf-8')
        .header('Cache-Control', 'private, no-store')
        .header(
          'Content-Disposition',
          `attachment; filename="leaderboard-${envId}-all-seasons.csv"`,
        )
        .send(await allSeasonsCsv(deps, envId))
    },
  )

  admin.get<{ Params: { id: string } }>('/seasons/:id/leaderboard.csv', async (request, reply) => {
    const season = await deps.storage.getSeason(request.params.id)
    if (season === undefined) {
      return reply.code(404).send({ error: 'no such season' })
    }
    return reply
      .type('text/csv; charset=utf-8')
      .header('Cache-Control', 'private, no-store')
      .header(
        'Content-Disposition',
        `attachment; filename="leaderboard-${season.id.slice(0, 8)}.csv"`,
      )
      .send(await leaderboardCsv(deps, season.id))
  })

  // The season's active submissions (one current attempt per participant, any status), each tagged with
  // whether a downloadable snapshot exists so the console can disable a download that has none.
  admin.get<{ Params: { id: string } }>('/seasons/:id/submissions', async (request, reply) => {
    const season = await deps.storage.getSeason(request.params.id)
    if (season === undefined) {
      return reply.code(404).send({ error: 'no such season' })
    }
    const active = await deps.storage.listActiveSubmissionsBySeason(season.id)
    // One batched name lookup for the whole listing; a missing user simply omits the field.
    const names = await deps.userDirectory.namesFor(active.map((submission) => submission.user_id))
    const rows = await Promise.all(
      active.map(async (submission) => ({
        ...submissionMetadata(submission),
        ...optionalField('user_name', names.get(submission.user_id)),
        has_snapshot:
          snapshotCanBeExposed(submission) && (await deps.snapshots.exists(submission.id)),
      })),
    )
    return reply.code(200).send(rows)
  })

  // The season's peer ratings, grouped both by rated agent and by rater in one read that feeds both
  // tables on the console. A comment is required with every rating, so the count is the note count.
  // Every participant with a submission appears in `by_rater`, including at zero, so the operator sees
  // who skipped the peer review. Raters and owners are resolved by name in one batched lookup.
  admin.get<{ Params: { id: string } }>('/seasons/:id/ratings', async (request, reply) => {
    const season = await deps.storage.getSeason(request.params.id)
    if (season === undefined) {
      return reply.code(404).send({ error: 'no such season' })
    }
    const [aggregates, allRatings, active] = await Promise.all([
      deps.storage.aggregateRatingsByAgent(season.id),
      deps.storage.listRatingsBySeason(season.id),
      deps.storage.listActiveSubmissionsBySeason(season.id),
    ])
    const newestFirst = (rows: Rating[]): Rating[] =>
      [...rows].sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    const ratingsByAgent = new Map<string, Rating[]>()
    const ratingsByRater = new Map<string, Rating[]>()
    for (const rating of allRatings) {
      const byAgentRows = ratingsByAgent.get(agentKey(rating)) ?? []
      byAgentRows.push(rating)
      ratingsByAgent.set(agentKey(rating), byAgentRows)
      const byRaterRows = ratingsByRater.get(rating.rater_user_id) ?? []
      byRaterRows.push(rating)
      ratingsByRater.set(rating.rater_user_id, byRaterRows)
    }
    const meta = deps.environments.get(season.env_id)
    // One batched lookup covering raters, rated owners, and every participant with a submission: a
    // participant who rated nobody still appears in `by_rater` by name, which is the zero-count row
    // the operator relies on to see who skipped the peer review.
    const names = await deps.userDirectory.namesFor([
      ...new Set(
        [
          ...allRatings.map((rating) => rating.agent_user_id),
          ...allRatings.map((rating) => rating.rater_user_id),
          ...active.map((submission) => submission.user_id),
        ].filter((id): id is string => id !== null),
      ),
    ])

    const byAgent = aggregates
      .map((row) => ({
        agent: enrichAgentRef(row.agent, names, meta),
        mean: row.mean,
        count: row.count,
        ratings: newestFirst(ratingsByAgent.get(agentRefKey(row.agent)) ?? []).map((rating) => ({
          score: rating.score,
          feedback: rating.feedback,
          rated_at: rating.updated_at,
          rater_user_id: rating.rater_user_id,
          ...optionalField('rater_name', names.get(rating.rater_user_id)),
        })),
      }))
      .sort((a, b) => b.mean - a.mean)

    const raterUserIds = [
      ...new Set([
        ...active.map((submission) => submission.user_id),
        ...allRatings.map((rating) => rating.rater_user_id),
      ]),
    ]
    const byRater = raterUserIds
      .map((raterUserId) => ({
        rater_user_id: raterUserId,
        ...optionalField('rater_name', names.get(raterUserId)),
        count: ratingsByRater.get(raterUserId)?.length ?? 0,
        ratings: newestFirst(ratingsByRater.get(raterUserId) ?? []).map((rating) => ({
          score: rating.score,
          feedback: rating.feedback,
          rated_at: rating.updated_at,
          agent: enrichAgentRef(agentRefFromColumns(rating), names, meta),
        })),
      }))
      .sort((a, b) => a.count - b.count)

    return reply.code(200).send({ by_agent: byAgent, by_rater: byRater })
  })

  // Download one submission's source as the stored `.tar.gz` (the filtered checkout, no `.git`).
  admin.get<{ Params: { submissionId: string } }>(
    '/submissions/:submissionId/download',
    async (request, reply) => {
      const submission = await deps.storage.getSubmission(request.params.submissionId)
      if (submission === undefined) {
        return reply.code(404).send({ error: 'no such submission' })
      }
      if (!snapshotCanBeExposed(submission) || !(await deps.snapshots.exists(submission.id))) {
        return reply.code(404).send({
          error: 'no snapshot for this submission',
          code: 'no_snapshot',
        })
      }
      const names = await deps.userDirectory.namesFor([submission.user_id])
      return reply
        .type('application/gzip')
        .header(
          'content-disposition',
          `attachment; filename="${submissionArchiveName(submission, names)}"`,
        )
        .send(deps.snapshots.stream(submission.id))
    },
  )

  // Download a whole season as one streamed `.tar.gz`. The staging dir is removed once the response has
  // finished sending (or aborted), tracked by the gzip stream's close/error.
  admin.get<{ Params: { id: string } }>(
    '/seasons/:id/submissions/download',
    async (request, reply) => {
      const season = await deps.storage.getSeason(request.params.id)
      if (season === undefined) {
        return reply.code(404).send({ error: 'no such season' })
      }
      const staging = await buildSeasonSubmissionArchive(deps, season)
      const archive = tar.pack(staging, { sort: true }).pipe(createGzip())
      let cleaned = false
      const cleanup = (): void => {
        if (cleaned) {
          return
        }
        cleaned = true
        void rm(staging, { recursive: true, force: true })
      }
      archive.on('close', cleanup)
      archive.on('error', cleanup)
      return reply
        .type('application/gzip')
        .header(
          'content-disposition',
          `attachment; filename="season-${season.id.slice(0, 8)}.tar.gz"`,
        )
        .send(archive)
    },
  )
}

function registerDevelopmentReadRoutes(admin: FastifyInstance, deps: AdminDeps): void {
  const reads = deps.llmDevelopment
  if (reads === undefined) return

  admin.get<{ Params: { seasonId: string } }>(
    '/seasons/:seasonId/llm-development',
    async (request, reply) => {
      try {
        const policy = await reads.keys.resolveReadPolicy(request.params.seasonId)
        const weights = modelCostWeights(policy.resolved.models)
        return reads.ledger
          .listParticipantUsage(request.params.seasonId)
          .map((participant) =>
            participantTotalView(participant, weights, policy.resolved.development.tokenBudget),
          )
      } catch (error) {
        const normalized = asLlmError(error)
        return reply.code(normalized.status).send(normalized.body())
      }
    },
  )

  admin.get<{
    Params: { seasonId: string; userId: string }
    Querystring: { cursor?: string; limit?: string }
  }>('/seasons/:seasonId/llm-development/users/:userId/calls', async (request, reply) => {
    const pagination = parseDevelopmentPagination(request.query)
    if (pagination === null) {
      return reply.code(400).send({ error: 'invalid pagination', code: 'invalid_pagination' })
    }
    try {
      const policy = await reads.keys.resolveReadPolicy(request.params.seasonId)
      const weights = modelCostWeights(policy.resolved.models)
      const page = reads.ledger.listUserCalls(
        request.params.seasonId,
        request.params.userId,
        pagination,
      )
      return developmentCallPageView(page, weights)
    } catch (error) {
      const normalized = asLlmError(error)
      return reply.code(normalized.status).send(normalized.body())
    }
  })
}

/**
 * Register the admin API under `/api/admin`, gated by a single operator `onRequest` guard. Returns
 * nothing; it mutates the passed instance by registering an encapsulated plugin.
 */
export async function registerAdminRoutes(app: FastifyInstance, deps: AdminDeps): Promise<void> {
  const depsVersion = deps.depsVersion ?? DEPS_VERSION

  await app.register(
    async (admin) => {
      // The single authorization choke point for the whole prefix. The session cookie rides both a
      // normal request and the log-stream WebSocket upgrade on the same origin, so one `requireAdmin`
      // guard serves both; a non-admin is rejected here before any handler runs. Returning the reply
      // signals Fastify the response is already sent.
      admin.addHook('onRequest', async (request, reply) => {
        const user = await deps.identity.requireAdmin(request, reply)
        if (user === undefined) {
          return reply
        }
      })

      registerAdminLogRoutes(admin, appLogBuffer())
      registerAdminLlmRoutes(admin, {
        llm: deps.llm,
        ...(deps.llmUpstream === undefined ? {} : { upstream: deps.llmUpstream }),
      })

      // --- Declare ---------------------------------------------------------------------------
      // Create an unreleased, submission-closed, play-closed season for the environment with a
      // default config carrying the current deps_version. Declaring does not auto-close any open
      // season; opening/closing are explicit lifecycle actions below.
      admin.post<{
        Params: { envId: string }
        Body: unknown
      }>('/environments/:envId/seasons', async (request, reply) => {
        const meta = deps.environments.get(request.params.envId)
        if (meta === undefined) {
          return reply.code(404).send({ error: 'no such environment' })
        }
        const parsed = DeclareSeasonBodySchema.safeParse(request.body ?? {})
        if (!parsed.success) {
          return reply.code(400).send({
            error: 'invalid season declaration',
            code: 'invalid_season_declaration',
            reason: zodReason(parsed.error),
          })
        }
        const requestedDepsVersion = parsed.data.deps_version ?? depsVersion
        if (!deps.knownDepsVersions.has(requestedDepsVersion)) {
          return unsupportedDepsVersion(reply, requestedDepsVersion, 'invalid_season_declaration')
        }
        const season = await deps.storage.createSeason({
          env_id: request.params.envId,
          deps_version: requestedDepsVersion,
          label: parsed.data.label ?? null,
        })
        return reply.code(201).send(seasonView(season))
      })

      // --- Delete ----------------------------------------------------------------------------
      // Only a fully private season with no activity can disappear. This is intentionally not a
      // general cleanup endpoint: runs and historical participant data are never cascaded or cancelled.
      admin.delete<{ Params: { id: string } }>('/seasons/:id', async (request, reply) => {
        const result = await deps.storage.deleteSeason(request.params.id)
        if (result.ok) {
          return reply.code(204).send()
        }
        if (result.reason === 'not_found') {
          return reply.code(404).send({ error: 'no such season' })
        }
        return reply.code(409).send({ error: result.reason, code: result.reason })
      })

      // --- Configure -------------------------------------------------------------------------
      // Replace the whole SeasonConfig through the typed codec, validating player counts against the
      // environment metadata. A config edit once runs exist (or a deps_version change once submissions
      // exist) is destructive, so it needs an explicit `?force=true` after the console's confirmation.
      admin.put<{
        Params: { id: string }
        Querystring: { force?: string }
        Body: unknown
      }>('/seasons/:id/config', async (request, reply) => {
        const season = await deps.storage.getSeason(request.params.id)
        if (season === undefined) {
          return reply.code(404).send({ error: 'no such season' })
        }
        const parsed = SeasonConfigSchema.safeParse(request.body)
        if (!parsed.success) {
          const issue = parsed.error.issues[0]
          const path = issue && issue.path.length > 0 ? issue.path.join('.') : '(root)'
          return reply.code(400).send({
            error: 'invalid season config',
            code: 'invalid_config',
            reason: issue ? `${path}: ${issue.message}` : 'invalid season config',
          })
        }
        if (!deps.knownDepsVersions.has(parsed.data.deps_version)) {
          return unsupportedDepsVersion(reply, parsed.data.deps_version, 'invalid_config')
        }
        if (parsed.data.overrides?.sandbox?.gpu === true && deps.sandbox?.gpuAvailable !== true) {
          return reply.code(400).send({
            error: 'invalid season config',
            code: 'invalid_config',
            reason: 'overrides.sandbox.gpu: this deployment has no GPUs (SANDBOX_GPU_VENDOR=none)',
          })
        }
        const unavailableAliases = unavailableLlmAliases(parsed.data, deps.llm.models)
        if (unavailableAliases.length > 0) {
          return reply.code(400).send({
            error: 'invalid season config',
            code: 'invalid_config',
            reason: `overrides.llm.models: aliases unavailable on this deployment: ${unavailableAliases.join(', ')}`,
          })
        }
        const meta = deps.environments.get(season.env_id)
        if (meta !== undefined) {
          const resolved = resolveSeasonParameters(meta, parsed.data.overrides?.parameters)
          if (resolved.issue !== undefined) {
            return reply.code(400).send({
              error: 'invalid season config',
              code: 'invalid_config',
              reason: `overrides.parameters.${resolved.issue.name}: ${resolved.issue.message}`,
            })
          }
          const matchIssue = validateSeasonMatches(
            meta,
            parsed.data.matches,
            resolveLayout(meta, resolved.values),
          )
          if (matchIssue !== null) {
            return reply.code(400).send({
              error: 'invalid season config',
              code: 'invalid_config',
              reason: matchIssue,
            })
          }
        }
        const force = parseForce(request.query.force)
        // A forced `deps_version` change wipes the season's submissions; capture them first so their
        // now-orphaned snapshots can be reclaimed once the edit lands.
        let priorSubmissionIds: string[] = []
        if (force) {
          await cancelActiveRunsForForcedEdit(deps, season.id)
          priorSubmissionIds = (await deps.storage.listActiveSubmissionsBySeason(season.id)).map(
            (submission) => submission.id,
          )
        }
        const result = await deps.storage.updateSeasonConfig(request.params.id, parsed.data, {
          force,
        })
        if (!result.ok) {
          return reply.code(409).send({ error: result.conflict, code: result.conflict })
        }
        // Best-effort snapshot cleanup: only the rows the forced edit actually deleted (gone now).
        for (const id of priorSubmissionIds) {
          if ((await deps.storage.getSubmission(id)) === undefined) {
            await deps.snapshots.delete(id).catch(() => undefined)
          }
        }
        return reply.code(200).send(seasonView(result.season))
      })

      // --- Season description ---------------------------------------------------------------
      // Public, display-only Season guidance. It stays outside config and remains editable after
      // submissions, runs, and release. Normalize source wrapping while keeping the content to one
      // Markdown paragraph.
      admin.put<{ Params: { id: string }; Body: unknown }>(
        '/seasons/:id/description',
        async (request, reply) => {
          const parsed = SeasonDescriptionBodySchema.safeParse(request.body)
          if (!parsed.success) {
            return reply.code(400).send({
              error: 'invalid season description',
              code: 'invalid_season_description',
              reason: zodReason(parsed.error),
            })
          }

          // The same normalize-and-validate rules the season seed's generated text satisfies, so an
          // operator can always save what the seed wrote.
          const normalized = normalizeSeasonDescription(parsed.data.markdown)
          const violation = seasonDescriptionViolation(normalized)
          if (violation === 'multiple_paragraphs') {
            return reply.code(400).send({
              error: 'season description must be one paragraph',
              code: 'season_description_multiple_paragraphs',
            })
          }
          if (violation === 'too_long') {
            return reply.code(400).send({
              error: 'season description too long',
              code: 'season_description_too_long',
            })
          }

          const updated = await deps.storage.setSeasonDescription(request.params.id, normalized)
          if (updated === undefined) {
            return reply.code(404).send({ error: 'no such season' })
          }
          return reply.code(200).send(seasonView(updated))
        },
      )

      // --- Template repository ---------------------------------------------------------------
      // This display and onboarding metadata does not affect a pinned submission, a session launch,
      // or an automated run, so operators may change it at any point in a season's lifecycle.
      admin.put<{ Params: { id: string }; Body: unknown }>(
        '/seasons/:id/template-repository',
        async (request, reply) => {
          const parsed = TemplateRepositoryBodySchema.safeParse(request.body)
          if (!parsed.success) {
            // Report a branch problem only when the branch is the sole thing wrong with the body.
            const branchIssue = parsed.error.issues.every(
              (issue) => issue.path[0] === 'template_repo_branch',
            )
            return reply.code(400).send({
              error: branchIssue
                ? 'invalid template repository branch'
                : 'invalid template repository URL',
              code: branchIssue ? 'invalid_template_repo_branch' : 'invalid_template_repo_url',
              reason: zodReason(parsed.error),
            })
          }
          const url = blankToNull(parsed.data.template_repo_url)
          if (url !== null && !isSafeTemplateRepoUrl(url)) {
            return reply.code(400).send({
              error: 'invalid template repository URL',
              code: 'invalid_template_repo_url',
            })
          }
          const branch = blankToNull(parsed.data.template_repo_branch)
          if (branch !== null && !isSafeTemplateBranch(branch)) {
            return reply.code(400).send({
              error: 'invalid template repository branch',
              code: 'invalid_template_repo_branch',
            })
          }
          const updated = await deps.storage.setSeasonTemplateRepository(request.params.id, {
            url,
            branch,
          })
          if (updated === undefined) {
            return reply.code(404).send({ error: 'no such season' })
          }
          return reply.code(200).send(seasonView(updated))
        },
      )

      // --- Rating prompt ---------------------------------------------------------------------
      // Set or clear the operator's season-wide rating prompt. Unlike config, this is editable at
      // any point in the season's life — it is display-only and never affects workflow execution.
      admin.put<{ Params: { id: string }; Body: unknown }>(
        '/seasons/:id/rating-prompt',
        async (request, reply) => {
          const season = await deps.storage.getSeason(request.params.id)
          if (season === undefined) {
            return reply.code(404).send({ error: 'no such season' })
          }
          const parsed = RatingPromptBodySchema.safeParse(request.body ?? {})
          if (!parsed.success) {
            const tooLong = parsed.error.issues.some(
              (issue) => issue.path[0] === 'prompt' && issue.code === 'too_big',
            )
            return reply.code(400).send({
              error: tooLong ? 'rating prompt too long' : 'invalid rating prompt',
              code: tooLong ? 'rating_prompt_too_long' : 'invalid_rating_prompt',
              reason: zodReason(parsed.error),
            })
          }
          const raw = parsed.data.prompt
          const prompt = raw === undefined || raw === null || raw === '' ? null : raw
          await deps.storage.setSeasonRatingPrompt(request.params.id, prompt)
          const updated = await deps.storage.getSeason(request.params.id)
          return reply.code(200).send(seasonView(updated ?? season))
        },
      )

      // --- Rename ----------------------------------------------------------------------------
      // Set or clear the season's operator-facing label. Like the rating prompt, the label is purely
      // descriptive and never affects execution, so it is editable at any point in the season's life.
      admin.put<{ Params: { id: string }; Body: unknown }>(
        '/seasons/:id/label',
        async (request, reply) => {
          const season = await deps.storage.getSeason(request.params.id)
          if (season === undefined) {
            return reply.code(404).send({ error: 'no such season' })
          }
          const parsed = RenameSeasonBodySchema.safeParse(request.body ?? {})
          if (!parsed.success) {
            const tooLong = parsed.error.issues.some(
              (issue) => issue.path[0] === 'label' && issue.code === 'too_big',
            )
            return reply.code(400).send({
              error: tooLong ? 'season label too long' : 'invalid season label',
              code: tooLong ? 'season_label_too_long' : 'invalid_season_label',
              reason: zodReason(parsed.error),
            })
          }
          const raw = parsed.data.label
          const label = raw === undefined || raw === null || raw.trim() === '' ? null : raw.trim()
          await deps.storage.setSeasonLabel(request.params.id, label)
          const updated = await deps.storage.getSeason(request.params.id)
          return reply.code(200).send(seasonView(updated ?? season))
        },
      )

      // --- Submission window -----------------------------------------------------------------
      admin.post<{ Params: { id: string } }>('/seasons/:id/submissions/open', (request, reply) =>
        flipSubmission(deps, reply, request.params.id, 'open'),
      )
      admin.post<{ Params: { id: string } }>('/seasons/:id/submissions/close', (request, reply) =>
        flipSubmission(deps, reply, request.params.id, 'closed'),
      )

      // --- Public play window ----------------------------------------------------------------
      admin.post<{ Params: { id: string } }>('/seasons/:id/play/open', (request, reply) =>
        flipPlay(deps, reply, request.params.id, 'open'),
      )
      admin.post<{ Params: { id: string } }>('/seasons/:id/play/close', (request, reply) =>
        flipPlay(deps, reply, request.params.id, 'closed'),
      )

      // --- Release ---------------------------------------------------------------------------
      admin.post<{ Params: { id: string } }>('/seasons/:id/release', (request, reply) =>
        flipRelease(deps, reply, request.params.id, 'released'),
      )
      admin.post<{ Params: { id: string } }>('/seasons/:id/unrelease', (request, reply) =>
        flipRelease(deps, reply, request.params.id, 'unreleased'),
      )

      // --- Trigger / re-run ------------------------------------------------------------------
      // Snapshot the config (incl. deps) and the eligible ready submissions, build the concrete
      // schedule with the pure scheduler, persist it with a pending run row, then enqueue the runner
      // and return the run id immediately. Never blocks on containers.
      admin.post<{ Params: { id: string } }>('/seasons/:id/runs', async (request, reply) => {
        const season = await deps.storage.getSeason(request.params.id)
        if (season === undefined) {
          return reply.code(404).send({ error: 'no such season' })
        }
        const latest = await deps.storage.getLatestRun(season.id)
        if (latest !== undefined && IN_PROGRESS_RUN.has(latest.status)) {
          return reply.code(409).send({
            error: 'a run is already in progress for this season',
            code: 'run_in_progress',
            run_id: latest.id,
          })
        }
        const meta = deps.environments.get(season.env_id)
        // The environment's `seat_order_matters` decides whether K submission seats expand as ordered
        // permutations or unordered combinations, so a missing environment must fail the trigger rather
        // than silently default to `false` and mis-schedule a seat-order-sensitive env (e.g. Hearts).
        if (meta === undefined) {
          return reply.code(409).send({
            error: `environment ${season.env_id} is not registered`,
            code: 'unknown_environment',
          })
        }
        // Non-null under the `requireAdmin` guard; the lookup is memoized, so this is not a second
        // query. The null branch is unreachable but keeps the attribution id honestly typed.
        const requestedBy = await deps.identity.resolveUser(request)
        if (requestedBy === null) {
          return reply.code(401).send({
            error: 'authentication required',
            code: 'auth_required',
          })
        }
        const outcome = await deps.storage.createRunWithSchedule(
          season.id,
          requestedBy.id,
          ({ config: frozen, submissions }) => {
            const parameters = resolveSeasonParameters(meta, frozen.overrides?.parameters)
            if (parameters.issue !== undefined) {
              return {
                ok: false,
                code: 'invalid_parameters',
                reason: `overrides.parameters.${parameters.issue.name}: ${parameters.issue.message}`,
              }
            }
            const layout = resolveLayout(meta, parameters.values)
            const matchIssue = validateSeasonMatches(meta, frozen.matches, layout)
            if (matchIssue !== null) {
              return {
                ok: false,
                code: 'invalid_config',
                reason: matchIssue,
              }
            }
            const schedule = buildSchedule({
              matches: frozen.matches,
              submissions,
              seatOrderMatters: meta.seat_order_matters,
              seatPlan: layout.planKey,
            })
            if (schedule.length === 0) {
              return {
                ok: false,
                code: 'empty_schedule',
                reason: 'the season resolves to no games',
              }
            }
            return {
              ok: true,
              parametersSnapshot: parameters.values,
              scheduledGames: schedule,
              llmPolicy: officialPolicy(resolveLlm(deps.llm, meta, frozen)),
            }
          },
        )
        if (!outcome.ok) {
          // An empty schedule is an ordinary 409; a season override the environment no longer accepts
          // is an operator-fixable 400 rather than the untyped failure a thrown error would produce.
          return reply.code(outcome.code === 'empty_schedule' ? 409 : 400).send({
            error:
              outcome.code === 'empty_schedule'
                ? 'the season resolves to an empty schedule'
                : 'invalid season config',
            code: outcome.code,
            reason: outcome.reason,
          })
        }
        deps.workflowRunner.enqueue(outcome.run.id)
        return reply.code(201).send({ id: outcome.run.id, status: outcome.run.status })
      })

      // --- Cancel ----------------------------------------------------------------------------
      admin.post<{ Params: { id: string; runId: string } }>(
        '/seasons/:id/runs/:runId/cancel',
        async (request, reply) => {
          const run = await deps.storage.getRun(request.params.runId)
          if (run === undefined || run.season_id !== request.params.id) {
            return reply.code(404).send({ error: 'no such run' })
          }
          if (!IN_PROGRESS_RUN.has(run.status)) {
            return reply.code(409).send({
              error: 'run is not in progress',
              code: 'run_not_in_progress',
            })
          }
          deps.workflowRunner.cancel(run.id)
          return reply.code(202).send({ id: run.id })
        },
      )

      // --- Status / list ---------------------------------------------------------------------
      // The full admin view: config, all three gates, the latest run with its per-game statuses, and
      // the computed boards even while unreleased. The board fields are empty until a run completes
      // (automated) or ratings arrive (human); steps 5/6 shape the public response from these.
      admin.get<{ Params: { id: string } }>('/seasons/:id', async (request, reply) => {
        const season = await deps.storage.getSeason(request.params.id)
        if (season === undefined) {
          return reply.code(404).send({ error: 'no such season' })
        }
        const meta = deps.environments.get(season.env_id)
        if (meta === undefined) {
          return reply.code(409).send({
            error: `environment ${season.env_id} is not registered`,
            code: 'unknown_environment',
          })
        }
        const latest = await deps.storage.getLatestRun(season.id)
        const games = latest === undefined ? [] : await deps.storage.listRunGames(latest.id)
        const latestResults = resultsByGame(
          latest === undefined ? [] : await deps.storage.listGameResultsByRun(latest.id),
        )
        // This is the same active-ready roster predicate the run transaction snapshots through
        // `createRunWithSchedule`. The count lets the browser project a draft without exposing the
        // roster or inventing a second eligibility rule.
        const eligibleSubmissionCount = await deps.storage.countActiveSubmissionsBySeason(
          season.id,
          'ready',
        )
        // The board's matchup table mirrors the public read: the latest completed run's games (decoded),
        // the same run the automated board aggregates. This differs from `latest` when the most recent
        // run failed, so the preview's matchups always match the board it sits beside. Resolve that run
        // once and feed it into the board read so both describe the identical run.
        const completed = await deps.storage.getLatestCompletedRun(season.id)
        const automated = await deps.storage.getAutomatedBoard(season.id, completed)
        // The human board reuses the automated board's replay links, so build it after and pass it in.
        const human = await deps.storage.getHumanBoard(season.id, automated)
        const completedGames =
          completed === undefined ? [] : await deps.storage.listRunGames(completed.id)
        const completedResults =
          completed?.id === latest?.id
            ? latestResults
            : resultsByGame(
                completed === undefined
                  ? []
                  : await deps.storage.listGameResultsByRun(completed.id),
              )
        // One batched name lookup covering everything this view attributes: the latest run's
        // requester, its frozen roster and scheduled seats, and both boards with their matchup table.
        const names = await deps.userDirectory.namesFor([
          ...(latest === undefined ? [] : [latest.requested_by, ...ownerIdsForRun(latest, games)]),
          ...agentOwnerIds([...automated, ...human].map((row) => row.agent)),
          ...gameOwnerIds(completedGames),
        ])
        // The season's environment metadata, so a built-in agent ref is enriched with its declared
        // label the same way a submission ref is enriched with its owner's display name.
        return reply.code(200).send({
          season: seasonView(season),
          settings: resolveSeasonDisplaySettings(meta, season, deps.llm),
          sandbox_defaults: sandboxDefaultsView(deps.sandbox),
          eligible_submission_count: eligibleSubmissionCount,
          latest_run:
            latest === undefined ? null : runView(latest, games, names, meta, latestResults),
          board: {
            automated: automated.map((row) => ({
              ...row,
              agent: enrichAgentRef(row.agent, names, meta),
            })),
            human: human.map((row) => ({
              ...row,
              agent: enrichAgentRef(row.agent, names, meta),
            })),
            games: completedGames.map((game) => runGameView(game, names, meta, completedResults)),
          },
        })
      })

      // --- Runs list / detail ----------------------------------------------------------------
      // The season's runs, newest first, as lightweight summaries (no frozen snapshots) for the
      // console's runs list. A single run's full view — including its scheduled games — is served by
      // the detail route below when the operator opens it.
      admin.get<{ Params: { id: string } }>('/seasons/:id/runs', async (request, reply) => {
        const season = await deps.storage.getSeason(request.params.id)
        if (season === undefined) {
          return reply.code(404).send({ error: 'no such season' })
        }
        const runs = await deps.storage.listRunsBySeason(season.id)
        const counts = await deps.storage.countRunGamesBySeason(season.id)
        const names = await deps.userDirectory.namesFor(runs.map((run) => run.requested_by))
        return reply
          .code(200)
          .send(runs.map((run) => runSummaryView(run, counts.get(run.id) ?? 0, names)))
      })

      // One run's full view with its scheduled games, the run-details page's primary read. The run
      // must belong to the season in the path, mirroring the cancel route's cross-season guard.
      admin.get<{ Params: { id: string; runId: string } }>(
        '/seasons/:id/runs/:runId',
        async (request, reply) => {
          const run = await deps.storage.getRun(request.params.runId)
          if (run === undefined || run.season_id !== request.params.id) {
            return reply.code(404).send({ error: 'no such run' })
          }
          const [games, results] = await Promise.all([
            deps.storage.listRunGames(run.id),
            deps.storage.listGameResultsByRun(run.id),
          ])
          // Batch the requester plus every roster and seated owner id in one lookup.
          const names = await deps.userDirectory.namesFor([
            run.requested_by,
            ...ownerIdsForRun(run, games),
          ])
          // The run's environment metadata, so a built-in seat is enriched with its declared label.
          const season = await deps.storage.getSeason(run.season_id)
          const meta = season === undefined ? undefined : deps.environments.get(season.env_id)
          return reply.code(200).send(runView(run, games, names, meta, resultsByGame(results)))
        },
      )

      // --- Submissions: list + downloads -----------------------------------------------------
      registerOperatorSubmissionRoutes(admin, deps)
      registerDevelopmentReadRoutes(admin, deps)

      // --- Log stream (WebSocket) ------------------------------------------------------------
      // Relay the running workflow's per-match container log lines and game-status transitions live,
      // then send a terminal event and close. Live-only: a late subscriber misses lines emitted before
      // it attached (buffered backlog is deferred polish). A run already terminal at attach time gets
      // an immediate terminal event and close, so the console always learns the run is done.
      admin.get<{ Params: { id: string; runId: string } }>(
        '/seasons/:id/runs/:runId/logs/ws',
        { websocket: true },
        (socket, request) => {
          void attachLogStream(deps, socket as unknown as ClientSocket, {
            seasonId: request.params.id,
            runId: request.params.runId,
          })
        },
      )
    },
    { prefix: '/api/admin' },
  )
}

/** A minimal close-capable socket, matching the `@fastify/websocket` socket surface we use. */
interface CloseableSocket extends ClientSocket {
  on(event: 'close', listener: () => void): void
}

/**
 * Wire one log-stream subscriber. Validates the run belongs to the season, sends an immediate
 * terminal for an already-finished run, otherwise subscribes to the runner and relays each event,
 * closing on the terminal. The subscription is torn down when the socket closes.
 */
async function attachLogStream(
  deps: AdminDeps,
  socket: ClientSocket,
  ids: { seasonId: string; runId: string },
): Promise<void> {
  const closeable = socket as CloseableSocket
  const run = await deps.storage.getRun(ids.runId)
  if (run === undefined || run.season_id !== ids.seasonId) {
    socket.close()
    return
  }
  const send = (event: RunEvent): void => {
    try {
      socket.send(JSON.stringify(event))
    } catch {
      // Socket already gone; the close handler tears the subscription down.
    }
  }

  // An already-terminal run has no live runner behind it. Emit its terminal verdict and close, on a
  // later tick so a just-connected client has attached its message listener first.
  if (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled') {
    setImmediate(() => {
      send({
        type: 'terminal',
        status: run.status as 'completed' | 'failed' | 'cancelled',
      })
      socket.close()
    })
    return
  }

  let unsubscribe = (): void => {}
  unsubscribe = deps.workflowRunner.subscribe(ids.runId, (event) => {
    send(event)
    if (event.type === 'terminal') {
      unsubscribe()
      socket.close()
    }
  })
  closeable.on('close', () => unsubscribe())
}

/**
 * Validate each match against the environment's fully resolved layout. This gate belongs outside the
 * structure-only season codec because declared builtins and restricted seats are environment facts.
 */
export function validateSeasonMatches(
  meta: EnvironmentMeta,
  matches: readonly MatchConfig[],
  layout: ResolvedLayout,
): string | null {
  const builtinNames = new Set(meta.builtin_agents.map((builtin) => builtin.name))
  for (const [matchIndex, match] of matches.entries()) {
    if (match.seats.length !== layout.seatCount) {
      return `matches.${matchIndex}.seats: ${match.seats.length} seats must equal the resolved layout count of ${layout.seatCount}`
    }
    for (const [seatIndex, seat] of layout.seats.entries()) {
      // The width check above pairs every layout seat with a spec.
      const spec = match.seats[seatIndex] as SeatSpec
      const where = `matches.${matchIndex}.seats.${seatIndex}`
      if (spec !== 'submission') {
        const name = spec.slice('builtin:'.length)
        if (!builtinNames.has(name)) {
          return `${where}: builtin ${name} is not declared by environment ${meta.env_id}`
        }
      }
      if (seat.restrictedBuiltin !== null && spec !== `builtin:${seat.restrictedBuiltin}`) {
        return `${where}: ${seat.seatId} must use builtin:${seat.restrictedBuiltin}`
      }
    }
  }
  return null
}

/** The editor's sandbox placeholders; null fields mean the deployment did not report a default. */
function sandboxDefaultsView(sandbox: AdminSandboxDeployment | undefined): {
  cpus: number | null
  memory_mb: number | null
  gpu_available: boolean
} {
  return {
    cpus: sandbox?.defaults.cpus ?? null,
    memory_mb: sandbox?.defaults.memoryMb ?? null,
    gpu_available: sandbox?.gpuAvailable === true,
  }
}

/** Parse the `?force=` query flag; the console sends it after a destructive-edit confirmation. */
function parseForce(raw: string | undefined): boolean {
  return raw === 'true' || raw === '1' || raw === 'yes'
}

/** Reject a season declaration/configuration that names no deployable base image. */
function unsupportedDepsVersion(
  reply: FastifyReply,
  depsVersion: number,
  code: 'invalid_season_declaration' | 'invalid_config',
): unknown {
  return reply.code(400).send({
    error: code === 'invalid_config' ? 'invalid season config' : 'invalid season declaration',
    code,
    reason: `deps_version ${depsVersion} is not supported by this deployment`,
  })
}

async function flipSubmission(
  deps: AdminDeps,
  reply: FastifyReply,
  id: string,
  status: 'open' | 'closed',
): Promise<unknown> {
  if (!(await ensureExists(deps, reply, id))) {
    return reply
  }
  const result = await deps.storage.setSubmissionStatus(id, status)
  if (!result.ok) {
    return reply.code(409).send({ error: result.conflict, code: result.conflict })
  }
  return reply.code(200).send(seasonView(result.season))
}

/** Forced config edits delete run rows; cancel live containers before those rows disappear. */
async function cancelActiveRunsForForcedEdit(deps: AdminDeps, seasonId: string): Promise<void> {
  const activeRuns = [
    ...(await deps.storage.listRunsByStatus('pending')),
    ...(await deps.storage.listRunsByStatus('running')),
  ].filter((run) => run.season_id === seasonId)
  for (const run of activeRuns) {
    deps.workflowRunner.cancel(run.id)
  }
}

async function flipPlay(
  deps: AdminDeps,
  reply: FastifyReply,
  id: string,
  status: 'open' | 'closed',
): Promise<unknown> {
  if (!(await ensureExists(deps, reply, id))) {
    return reply
  }
  const result = await deps.storage.setPlayStatus(id, status)
  if (!result.ok) {
    return reply.code(409).send({ error: result.conflict, code: result.conflict })
  }
  return reply.code(200).send(seasonView(result.season))
}

async function flipRelease(
  deps: AdminDeps,
  reply: FastifyReply,
  id: string,
  status: 'released' | 'unreleased',
): Promise<unknown> {
  if (!(await ensureExists(deps, reply, id))) {
    return reply
  }
  const season = await deps.storage.setReleaseStatus(id, status)
  return reply.code(200).send(seasonView(season))
}

/** 404 when the season is absent so the gate setters never run against a missing row. */
async function ensureExists(deps: AdminDeps, reply: FastifyReply, id: string): Promise<boolean> {
  const season = await deps.storage.getSeason(id)
  if (season === undefined) {
    await reply.code(404).send({ error: 'no such season' })
    return false
  }
  return true
}
