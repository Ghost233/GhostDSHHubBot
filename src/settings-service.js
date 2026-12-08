/**
 * hub-bot 设置的 Remote 服务：DSH GUI 的 client 半侧（client/）通过 ctx.remote.hubBotSettings
 * 读写运行时设置。read/update 直接委托 index.js 的 settingsView/applySettings 闭包——
 * 与面板的 HTTP API 是同一条路径（同一份 overlay、同一套校验、同一批 live 副作用），
 * 两个入口永远一致。
 *
 * 纯 JS 没有装饰器语法：Remote 方法用 markRemote 手动标记——等价于官方 TS 包的 @Remote()，
 * 走同一个 addMarkerInitializer → prototype 标记通路，Gateway 的 source-mode 发现照常工作。
 */
import { Remote, RemoteError, TypertRemoteService, principalOf } from '@deepseek-ai/dsh-typert-protocol'

/**
 * Manually applies the @Remote marker to one prototype method (decorator-desugared form for plain JS).
 * The decorator's initializer marks the method on the instance's prototype; we run that initializer
 * against a throwaway object whose prototype is cls.prototype — no construction of the real service.
 */
function markRemote(cls, methodName, options) {
  const context = {
    kind: 'method',
    name: methodName,
    static: false,
    private: false,
    addInitializer(fn) { fn.call(Object.create(cls.prototype)) },
  }
  // 无选项时走 Remote 的裸调用形式（等价于无参 @Remote）；带选项才用装饰器柯里化形式——
  // Remote({}) 空对象会被 markerOptions 拒绝（至少要有 name/mode/resources 之一）。
  if (options && Object.keys(options).length > 0) Remote(options)(null, context)
  else Remote(undefined, context)
}

export class HubBotSettingsService extends TypertRemoteService {
  /**
   * @param {import('cordis').Context} ctx
   * @param {{ settingsView: () => Promise<object>, applySettings: (patch: object) => Promise<object>, listOwners: () => object[] | Promise<object[]>, modelCatalog: () => Promise<object>, overview: () => Promise<object>, resolveTicket: (req: { ticketId: string, resolution: string, message?: string }) => Promise<object> }} deps
   */
  constructor(ctx, deps) {
    super(ctx, 'hubBotSettings')
    this.deps = deps
  }

  /** Current settings view: effective config (profile ⊕ overlay) plus live source status. */
  async read() {
    return await this.deps.settingsView()
  }

  /** Applies one settings patch; validation failures reject (message carries the offending key). */
  async update(patch) {
    try {
      return await this.deps.applySettings(patch)
    } catch (error) {
      if (error?.name === 'SettingsError' || error?.statusCode === 400) {
        throw new RemoteError('settings/invalid', error.message ?? 'invalid settings patch', {})
      }
      throw error
    }
  }

  /** Owner registry rows projected for the GUI panel (read-only, plain JSON). */
  async listOwners() {
    const rows = await this.deps.listOwners()
    // 会话工作区反查（turn 109）: owner.sessionId ∈ ws.sessionIds → 该会话落在哪个 DSH 工作区——
    // 面板「工作区」列让「这个负责人的会话在哪」一眼可查。registry 缺席（老 DSH）→ 列留空。
    let sessionToWorkspace = new Map()
    try {
      const wsList = (await this.deps.listWorkspaces?.()) ?? []
      for (const ws of wsList) {
        for (const sid of ws.sessionIds ?? []) {
          if (!sessionToWorkspace.has(sid)) sessionToWorkspace.set(sid, { workspaceId: ws.workspaceId ?? null, title: ws.title ?? null })
        }
      }
    } catch { /* 反查失败不阻塞列表 */ }
    // 会话标题（round 27）: 反查绑定会话的标题，卡片上「这个负责人在哪个会话里干活」一眼可读。
    let sessionTitles = {}
    try {
      const ids = rows.map(r => r.sessionId).filter(Boolean)
      sessionTitles = (await this.deps.readSessionTitles?.(ids)) ?? {}
    } catch { /* 标题缺席退化为短 id */ }
    return rows.map(row => ({
      id: row.id,
      role: row.role ?? null,
      kind: row.kind ?? null,
      workspace: row.workspace ?? null,
      ...(row.kind === 'workspace' && { workspaceId: row.workspaceId ?? null,
        repositories: Array.isArray(row.repositories) ? row.repositories : [] }),
      cwd: row.cwd ?? null,
      sessionId: row.sessionId ?? null,
      sessionTitle: (row.sessionId && sessionTitles[row.sessionId]) || null,
      status: row.status ?? null,
      createdAt: row.createdAt ?? null,
      dshWorkspace: (row.sessionId && sessionToWorkspace.get(row.sessionId)) ?? null,
    }))
  }

  /** DSH 工作区枚举（关联式归位的选择器数据）: 只读投影，列不出时给空数组（选择器降级为「自动」）。 */
  async listWorkspaces() {
    const rows = await this.deps.listWorkspaces()
    return (rows ?? []).map(w => ({ workspaceId: w.workspaceId ?? null, title: w.title ?? null, path: w.path ?? null }))
  }

  async workspaceCatalog() {
    return await this.deps.workspaceCatalog()
  }

  async configureWorkspace(request) {
    try { return await this.deps.configureWorkspace(request ?? {}) }
    catch (error) {
      if (error?.status === 400 || error?.statusCode === 400 || error?.name === 'RegistryError') {
        throw new RemoteError('workspace/invalid', error.message, {})
      }
      throw error
    }
  }

  /** 死信重投: {id} 单条 / {all:true} 全部；返回 {retried}。无匹配死信 → 404 语义。 */
  async retryOutbox(request) {
    try {
      return await this.deps.retryOutbox(request ?? {})
    } catch (error) {
      if (error?.statusCode === 404 || error?.statusCode === 400) throw new RemoteError('outbox/invalid', error?.message ?? 'invalid retry request', {})
      throw error
    }
  }

  /** 死信丢弃（round 41）: {id} 单条 / {all:true} 全部；返回 {discarded}。 */
  async discardOutbox(request) {
    try {
      return await this.deps.discardOutbox(request ?? {})
    } catch (error) {
      if (error?.statusCode === 404 || error?.statusCode === 400) throw new RemoteError('outbox/invalid', error?.message ?? 'invalid discard request', {})
      throw error
    }
  }

  /** 面板「自检」 (round 53): 模拟飞书消息走完整链路的直通方法。 */
  async selfTest() {
    try {
      return await this.deps.selfTest()
    } catch (error) {
      if ((error?.status ?? error?.statusCode) === 400) throw new RemoteError('self-test/unavailable', error.message ?? 'self-test unavailable', {})
      throw error
    }
  }

  /** Share the host's grouped model catalog with both settings pickers as plain JSON. */
  async modelCatalog() {
    const value = await this.deps.modelCatalog()
    return value === undefined ? null : JSON.parse(JSON.stringify(value))
  }

  /** Ticket board overview (three-questions view) — same builder as the HTTP panel API. */
  async overview() {
    return await this.deps.overview()
  }

  /** Read the original message and its attributed reply without extending the overview payload. */
  async messageDetail(request) {
    const id = request?.triggerId
    if (typeof id !== 'string' || !id.trim()) throw new RemoteError('message/invalid', 'A message ID is required.', {})
    const detail = await this.deps.messageDetail(id)
    if (!detail) throw new RemoteError('message/not-found', 'This message record is no longer available.', {})
    return detail
  }

  async ticketDetail(ticketId) {
    if (typeof ticketId !== 'string' || !ticketId.trim()) throw new RemoteError('ticket/invalid', 'A ticket ID is required.', {})
    const detail = await this.deps.ticketDetail(ticketId)
    if (!detail) throw new RemoteError('ticket/not-found', 'Unknown ticket.', {})
    return detail
  }

  async notificationDetail(request) {
    const id = request?.id
    if (typeof id !== 'string' || !id.trim()) throw new RemoteError('notification/invalid', 'A notification ID is required.', {})
    const detail = await this.deps.notificationDetail(id)
    if (!detail) throw new RemoteError('notification/not-found', 'Unknown notification.', {})
    return detail
  }

  async ownerWorkspace(request) {
    try {
      return await this.deps.ownerWorkspace(request)
    } catch (error) {
      if (error?.status === 400) throw new RemoteError('owner-workspace/invalid', error.message, {})
      if (error?.status === 404) throw new RemoteError('owner-workspace/not-found', error.message, {})
      throw error
    }
  }

  async configureTopicModel(request) {
    if (principalOf(this.ctx.invocation)) {
      throw new RemoteError('remote-access/denied', '只有 DSH 所有者可以指定专题模型。', {})
    }
    try {
      return await this.deps.configureTopicModel(request)
    } catch (error) {
      if (error?.name === 'RouterError') throw new RemoteError('topic-model/' + error.code, error.message, {})
      throw error
    }
  }

  async resolveFeishuTopicLink(linkId) {
    if (principalOf(this.ctx.invocation)) {
      throw new RemoteError('remote-access/denied', '只有 DSH 所有者可以打开飞书话题链接。', {})
    }
    const session = await this.deps.resolveFeishuTopicLink(linkId)
    if (!session) {
      throw new RemoteError('feishu-topic-link/unavailable', '专题链接已失效或超出绑定范围，请核对原话题和工作区。', {})
    }
    return session
  }

  async ownerSwitchAction(request) {
    try {
      return await this.deps.ownerSwitchAction(request ?? {})
    } catch (error) {
      if (error?.status === 400 || ['OwnerSwitchError', 'HandoffSummaryError', 'RouterError'].includes(error?.name)) {
        throw new RemoteError('owner-switch/' + (error.code ?? 'invalid'), error.message, {})
      }
      throw error
    }
  }

  async handoffSummaryAction(request) {
    try {
      return await this.deps.handoffSummaryAction(request)
    } catch (error) {
      if (error?.status === 400 || error?.name === 'HandoffSummaryError') {
        throw new RemoteError('handoff-summary/' + (error.code ?? 'invalid'), error.message, {})
      }
      throw error
    }
  }

  async listRuns(request) {
    try {
      return await this.deps.listRuns(request ?? {})
    } catch (error) {
      if (error?.status === 400 || error?.statusCode === 400) throw new RemoteError('runs/invalid', error.message, {})
      throw error
    }
  }

  async runDetail(request) {
    const id = request?.id
    if (typeof id !== 'string' || !id.trim()) throw new RemoteError('runs/invalid', 'A run ID is required.', {})
    const run = await this.deps.runDetail(id)
    if (!run) throw new RemoteError('runs/not-found', 'This background run is no longer available.', {})
    return run
  }

  async timerAction(request) {
    try {
      return await this.deps.timerAction(request ?? {})
    } catch (error) {
      if ([400, 404].includes(error?.status ?? error?.statusCode)) {
        throw new RemoteError('timer/invalid', error.message, {})
      }
      throw error
    }
  }

  /** Start the feishu scan-to-bind device flow (idempotent: a pending registration is not restarted). */
  async startFeishuRegister() {
    try {
      return await this.deps.startFeishuRegister()
    } catch (error) {
      if (error?.name === 'SettingsError' || error?.statusCode === 400) {
        throw new RemoteError('feishu/unavailable', error.message ?? 'feishu register unavailable', {})
      }
      throw error
    }
  }

  /** One-click confirm/reject on a person/confirm ticket — same state-machine path as route_to_owner. */
  async resolveTicket(request) {
    try {
      return await this.deps.resolveTicket(request ?? {})
    } catch (error) {
      if (error?.name === 'SettingsError' || error?.statusCode === 400 || error?.statusCode === 404 || error?.name === 'RouterError') {
        throw new RemoteError('ticket/invalid', error.message ?? 'invalid ticket resolution', {})
      }
      throw error
    }
  }

  async githubResultAction(request) {
    try {
      return await this.deps.githubResultAction(request ?? {})
    } catch (error) {
      if ((error?.status ?? error?.statusCode) === 400 || error?.name === 'RouterError') {
        throw new RemoteError('github-result/invalid', error.message, {})
      }
      throw error
    }
  }
}

markRemote(HubBotSettingsService, 'read', {})
markRemote(HubBotSettingsService, 'update', {})
markRemote(HubBotSettingsService, 'listOwners', {})
markRemote(HubBotSettingsService, 'modelCatalog', {})
markRemote(HubBotSettingsService, 'listWorkspaces', {})
markRemote(HubBotSettingsService, 'workspaceCatalog', {})
markRemote(HubBotSettingsService, 'configureWorkspace', {})
markRemote(HubBotSettingsService, 'retryOutbox', {})
markRemote(HubBotSettingsService, 'discardOutbox', {})
markRemote(HubBotSettingsService, 'selfTest', {})
markRemote(HubBotSettingsService, 'overview', {})
markRemote(HubBotSettingsService, 'messageDetail', {})
markRemote(HubBotSettingsService, 'ticketDetail', {})
markRemote(HubBotSettingsService, 'notificationDetail', {})
markRemote(HubBotSettingsService, 'ownerSwitchAction', {})
markRemote(HubBotSettingsService, 'ownerWorkspace', {})
markRemote(HubBotSettingsService, 'configureTopicModel', {})
markRemote(HubBotSettingsService, 'resolveFeishuTopicLink', {})
markRemote(HubBotSettingsService, 'handoffSummaryAction', {})
markRemote(HubBotSettingsService, 'listRuns', {})
markRemote(HubBotSettingsService, 'runDetail', {})
markRemote(HubBotSettingsService, 'timerAction', {})
markRemote(HubBotSettingsService, 'resolveTicket', {})
markRemote(HubBotSettingsService, 'githubResultAction', {})
markRemote(HubBotSettingsService, 'startFeishuRegister', {})
