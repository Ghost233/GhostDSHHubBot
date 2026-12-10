import { CONFIRM_TIMEOUT_MS } from './tasks.js'
import { insertOutbox, updateOutboxRow } from './outbox.js'

export const GITHUB_RESULT_KIND = 'github-result'
const REPOSITORY = /^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/
const OBJECT_URL = /^https:\/\/github\.com\/([A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+)\/(issues|pull)\/([1-9]\d*)$/

export function validGitHubRepo(value) {
  return typeof value === 'string' && REPOSITORY.test(value) && !/\/\.{1,2}$/.test(value)
}

export function githubResultObject(url) {
  const match = typeof url === 'string' && OBJECT_URL.exec(url)
  const issueNumber = Number(match?.[3])
  if (!Number.isSafeInteger(issueNumber) || !validGitHubRepo(match?.[1])) return undefined
  return { repo: match[1], itemKind: match[2] === 'pull' ? 'pr' : 'issue', issueNumber, url }
}

export function sameResultObject(left, right) {
  return Boolean(left && right && left.repo.toLowerCase() === right.repo.toLowerCase()
    && left.itemKind === right.itemKind && left.issueNumber === right.issueNumber
    && (left.objectId === undefined || right.objectId === undefined || left.objectId === right.objectId))
}

export function workspaceGitHubResultTarget(owner, trigger) {
  const source = trigger?.source
  const binding = source?.workspaceBinding
  if (owner?.kind !== 'workspace' || owner.recycled || trigger?.kind !== 'github' || trigger.ownerId !== owner.id
    || source?.kind !== 'github' || source.localOnly !== true || !validGitHubRepo(source.repo)
    || !Number.isSafeInteger(source.objectId) || source.objectId < 1 || !binding
    || !owner.repositories?.some(repo => repo.name === binding.name && repo.cwd === binding.cwd
      && validGitHubRepo(repo.githubRepo) && repo.githubRepo.toLowerCase() === source.repo.toLowerCase())) return undefined
  const object = githubResultObject(source.url)
  if (sameResultObject({ ...source, itemKind: source.event }, object)) {
    return { ...object, objectId: source.objectId, workspaceBinding: binding }
  }
}

export function autoPublishesResult(config, target) {
  return (config?.autoPublishRepos ?? []).some(repo => repo.toLowerCase() === target.repo.toLowerCase())
}

export function githubResultRow(store, ticketId, resultVersion) {
  const row = store.db.prepare('SELECT value FROM outbox WHERE id = ?')
    .get('out-github-result-' + ticketId + '-' + resultVersion)
  return row && JSON.parse(row.value)
}

export function rejectedGitHubResult(row) {
  if (row?.deliveryStatus !== 'failed') return undefined
  if (row.rejection?.requestNotStarted === true) return row.rejection
  const legacy = /^GitHub 明确拒绝提交 \(HTTP ([45]\d{2})\)。$/u.exec(row.reason ?? '')
  const status = row.rejection?.status ?? Number(legacy?.[1])
  return Number.isInteger(status) && status >= 400 && status < 500 && status !== 408
    ? row.rejection ?? { status } : undefined
}

export function readGitHubResultDelivery(store, ticketId, resultVersion) {
  const row = resultVersion && githubResultRow(store, ticketId, resultVersion)
  if (!row || (['pending', 'draft'].includes(row.deliveryStatus) && !hasGitHubPublicResult(row))) return undefined
  return {
    target: row.target.url, resultVersion: row.resultVersion, state: row.deliveryStatus, draft: row.body,
    ...(row.expiresAt && { expiresAt: row.expiresAt }), ...(row.commentId && { commentId: row.commentId, url: row.url }),
    ...(rejectedGitHubResult(row) && { canPrepareAgain: true }),
    ...(row.reason && { reason: row.reason }),
  }
}

export function readGitHubResult(store, ticket) {
  if (!ticket.githubResult) return undefined
  const delivery = readGitHubResultDelivery(store, ticket.id, ticket.resultVersion)
  return { ...ticket.githubResult, ...(delivery && { delivery }) }
}

function publicText(text) {
  return text.replace(/[&<>@]/gu, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '@': '&#64;' })[char])
    .replace(/[\\`*_~\[\]]/gu, '\\$&')
}

export function normalizeGitHubPublicResult(summary, evidence) {
  if (summary === undefined && (evidence === undefined || (Array.isArray(evidence) && evidence.length === 0))) return undefined
  const publicLine = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 300
    && !/[\u0000-\u001f\u007f\u2028\u2029]/u.test(value)
  if (!publicLine(summary) || !Array.isArray(evidence) || evidence.length < 1 || evidence.length > 5 || !evidence.every(publicLine)) return null
  return { summary: summary.trim(), evidence: evidence.map(value => value.trim()) }
}

export function hasGitHubPublicResult(row) {
  if (row.publicResult === true) return true
  // Older pending rows can be valid. Keep the formatted conclusion and evidence
  // when both are present, while retiring the old closure-only placeholder.
  const [, summary, heading, evidence] = row.body?.split('\n\n') ?? []
  return Boolean(summary && heading === '公开证据' && evidence?.startsWith('- '))
}

export function recordGitHubResult(store, ticket, config, publicResult, at) {
  const target = ticket.githubResult?.targets.find(object => object.url === ticket.githubResult.primary)
  const content = normalizeGitHubPublicResult(publicResult?.summary, publicResult?.evidence)
  if (!target || !content) return
  const previous = githubResultRow(store, ticket.id, ticket.resultVersion)
  const expired = previous?.deliveryStatus === 'draft' && !(Date.parse(previous.expiresAt) > Date.parse(at))
  const placeholder = previous && ['pending', 'draft'].includes(previous.deliveryStatus) && !hasGitHubPublicResult(previous)
  const rejected = rejectedGitHubResult(previous)
  if (previous && (!sameResultObject(previous.target, target) || (!expired && !placeholder && !rejected))) return
  const automatic = !rejected && previous?.deliveryStatus !== 'draft' && autoPublishesResult(config, target)
  const body = ['DSH 已核验并结案。', publicText(content.summary), '公开证据',
    ...content.evidence.map(value => '- ' + publicText(value)),
    '工单 ' + ticket.id + ' · 结果版本 `' + ticket.resultVersion + '`'].join('\n\n')
  const result = { kind: GITHUB_RESULT_KIND, state: 'recorded', deliveryStatus: automatic ? 'pending' : 'draft',
    id: 'out-github-result-' + ticket.id + '-' + ticket.resultVersion, ticketId: ticket.id, ownerId: ticket.owner,
    ownerSessionId: ticket.targetSession, target, resultVersion: ticket.resultVersion,
    to: 'github-result:' + target.url, body, automatic, publicResult: true,
    ...(!automatic && { expiresAt: new Date(Date.parse(at) + CONFIRM_TIMEOUT_MS).toISOString() }),
  }
  if (previous) updateOutboxRow(store, { ...result, createdAt: previous.createdAt })
  else insertOutbox(store, result, () => Date.parse(at))
  return result
}

export function supersedeGitHubResult(store, ticket) {
  if (!ticket.resultVersion) return
  const row = githubResultRow(store, ticket.id, ticket.resultVersion)
  if (row && ['draft', 'pending'].includes(row.deliveryStatus)) {
    updateOutboxRow(store, { ...row, deliveryStatus: 'superseded' })
  }
}
