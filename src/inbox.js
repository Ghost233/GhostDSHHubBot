export const FEISHU_SOURCE_MARK = '[hub-bot 飞书 '
export const UNSUPPORTED_MESSAGE_TYPE = '暂不支持该消息类型'

/** Old Feishu records used a bare chat ID; official IM prefixes the same chat with its bot key. */
export function sameFeishuChat(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false
  if (a === b) return true
  const bare = value => /^oc[-_][a-z0-9_-]+$/i.test(value)
  const official = value => /^lark:[^|]+\|(oc[-_][a-z0-9_-]+)$/i.exec(value)?.[1]
  return (bare(a) && official(b) === a) || (bare(b) && official(a) === b)
}

/** Render delivery from the original trigger and its saved authorization. */
export function feishuPrompt(trigger) {
  const { chatId, messageId, addressing } = trigger.source
  const { actor, at } = trigger.authorization
  return FEISHU_SOURCE_MARK + chatId + '/' + messageId + '] ' + trigger.message
    + '\n\n来源：feishu 用户 ' + actor + '（' + (addressing === 'direct' ? '私聊' : '群聊 @bot') + '）于 ' + at
    + `；回复本消息用 reply_source to='feishu:chat:${chatId}' triggerRef='${trigger.id}'。`
    + (messageId.startsWith('om_selftest-') ? '' : `路由、追问或裁决时，调用 route_to_owner 传入本次消息的 triggerRef='${trigger.id}'。`)
}
